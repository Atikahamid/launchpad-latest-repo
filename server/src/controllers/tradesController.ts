import { Request, Response } from 'express';
import { getLatestTrades, ingestOnceAndBroadcast } from '../services/tradeServices';
import { fetchRecentSwapsFromBirdeye } from '../services/tradeServices';
import knex from '../db/knex';

export async function listLatestTrades(req: Request, res: Response) {
    try {
        const limit = Math.min(Number(req.query.limit || 20), 200);
        const rows = await getLatestTrades(limit);
        res.json({ success: true, items: rows });
    } catch (e: any) {
        console.error('listLatestTrades error:', e?.message || e);
        res.status(500).json({ success: false, error: 'Failed to load trades' });
    }
}


export async function ingestNow(req: Request, res: Response) {
    try {
        const io = (req as any).webSocketService?.io;
        const result = await ingestOnceAndBroadcast(io);
        res.json({ success: true, ...result });
    } catch (e: any) {
        console.error('ingestNow error:', e?.message || e);
        res.status(500).json({ success: false, error: 'Ingest failed' });
    }
}
export async function fetchTrades(req: Request, res: Response) {
    try {
    const data = await fetchRecentSwapsFromBirdeye();
    res.json(data);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

const timeframes = {
  '1m': 60 * 1000,
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000
};

async function updateChartData(trx: any, coinId: string, price: number, volume: number) {
  const now = Date.now();
  
  for (const [tf, ms] of Object.entries(timeframes)) {
    const periodStart = new Date(Math.floor(now / ms) * ms);
    
    const existing = await trx('coin_charts')
      .where({ coin_id: coinId, timeframe: tf, period_start: periodStart })
      .first();
      
    if (existing) {
      await trx('coin_charts')
        .where({ id: existing.id })
        .update({
          high: Math.max(existing.high, price),
          low: Math.min(existing.low, price),
          close: price,
          volume: parseFloat(existing.volume) + volume,
          updated_at: trx.fn.now()
        });
    } else {
      await trx('coin_charts').insert({
        coin_id: coinId,
        timeframe: tf,
        period_start: periodStart,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: volume
      });
    }
  }
}

export async function getChartData(req: Request, res: Response) {
  try {
    const { coinId } = req.params;
    const { timeframe = '1m', limit = 1000 } = req.query;
    
    const charts = await knex('coin_charts')
      .where({ coin_id: coinId, timeframe: timeframe as string })
      .orderBy('period_start', 'asc')
      .limit(Number(limit));
      
    res.json({ success: true, data: charts });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
}

export async function recordSwap(req: Request, res: Response) {
  const {
    userId,
    coinId,
    type,
    price,
    inputAmount,
    outputAmount,
    txHash,
    usdValue,
    referralCode,
    creatorId,
    creatorFeeUsd
  } = req.body;

  if (!userId || !coinId || !type || !price || !txHash) {
    return res.status(400).json({ success: false, error: 'Missing required parameters' });
  }

  const trx = await knex.transaction();

  try {
    // 1. Insert into trades table
    const [newTrade] = await trx('trades').insert({
      user_id: userId,
      coin_id: coinId,
      type: type, // 'buy' or 'sell'
      price: price,
      input_amount: inputAmount || 0,
      output_amount: outputAmount || 0,
      tx_hash: txHash,
      usd_value: usdValue || 0
    }).returning('*');

    // 2. Update coins table (Volume and Price)
    // First, get the current coin info
    const coin = await trx('coins').where({ id: coinId }).first();
    if (coin) {
      const newVolume = parseFloat(coin.volume_24h || 0) + parseFloat(usdValue || 0);
      const newBondingAmount = type === 'buy' 
        ? parseFloat(coin.bonding_current_amount || 0) + parseFloat(usdValue || 0)
        : Math.max(0, parseFloat(coin.bonding_current_amount || 0) - parseFloat(usdValue || 0));
        
      const bondingProgress = coin.bonding_target_amount && coin.bonding_target_amount > 0
        ? (newBondingAmount / coin.bonding_target_amount) * 100
        : coin.bonding_progress;

      const updateData: any = {
        current_price: price,
        volume_24h: newVolume,
        bonding_current_amount: newBondingAmount,
        bonding_progress: bondingProgress,
      };

      // Update ATH if the new price is higher
      if (!coin.ath_price || parseFloat(price) > parseFloat(coin.ath_price)) {
        updateData.ath_price = price;
        // Approximation of new ath_marketcap (price * total_supply)
        updateData.ath_marketcap = parseFloat(price) * parseFloat(coin.total_supply || 0);
      }

      await trx('coins').where({ id: coinId }).update(updateData);
    }

    // 3. Update user_coins (User's holdings)
    const userCoin = await trx('user_coins').where({ user_id: userId, coin_id: coinId }).first();

    if (type === 'buy') {
      const tokensToAdd = parseFloat(outputAmount || 0);
      if (userCoin) {
        const currentTokens = parseFloat(userCoin.tokens_held || 0);
        const currentTotalCost = currentTokens * parseFloat(userCoin.avg_buy_price || 0);
        const newTotalCost = currentTotalCost + parseFloat(usdValue || 0);
        const newTotalTokens = currentTokens + tokensToAdd;
        const newAvgBuyPrice = newTotalTokens > 0 ? newTotalCost / newTotalTokens : 0;

        await trx('user_coins').where({ id: userCoin.id }).update({
          tokens_held: newTotalTokens,
          avg_buy_price: newAvgBuyPrice,
          updated_at: trx.fn.now()
        });
      } else {
        await trx('user_coins').insert({
          user_id: userId,
          coin_id: coinId,
          tokens_held: tokensToAdd,
          avg_buy_price: price,
        });
      }
    } else if (type === 'sell' && userCoin) {
      const tokensToSubtract = parseFloat(inputAmount || 0);
      const currentTokens = parseFloat(userCoin.tokens_held || 0);
      const newTotalTokens = Math.max(0, currentTokens - tokensToSubtract);

      await trx('user_coins').where({ id: userCoin.id }).update({
        tokens_held: newTotalTokens,
        updated_at: trx.fn.now()
      });
    }

    // 4. Update user_portfolio
    const portfolio = await trx('user_portfolio').where({ user_id: userId }).first();
    if (portfolio) {
      if (type === 'buy') {
        await trx('user_portfolio').where({ user_id: userId }).update({
          total_invested: parseFloat(portfolio.total_invested || 0) + parseFloat(usdValue || 0),
          last_updated: trx.fn.now()
        });
      } else if (type === 'sell') {
        // Calculate realized PnL
        const avgBuyPrice = userCoin ? parseFloat(userCoin.avg_buy_price || 0) : 0;
        const tokensSold = parseFloat(inputAmount || 0);
        const costBasis = avgBuyPrice * tokensSold;
        const profit = parseFloat(usdValue || 0) - costBasis;

        await trx('user_portfolio').where({ user_id: userId }).update({
          realized_pnl: parseFloat(portfolio.realized_pnl || 0) + profit,
          last_updated: trx.fn.now()
        });
      }
    } else {
      if (type === 'buy') {
        await trx('user_portfolio').insert({
          user_id: userId,
          total_value: usdValue || 0,
          total_invested: usdValue || 0,
          unrealized_pnl: 0,
          realized_pnl: 0
        });
      }
    }

    // 5. Update creator_earnings (Optional)
    if (creatorId && creatorFeeUsd && parseFloat(creatorFeeUsd) > 0) {
      // Record earning tx
      await trx('earning_tx').insert({
        creator_id: creatorId,
        coin_id: coinId,
        amount: creatorFeeUsd,
        type: 'fee',
        reference_id: txHash
      });

      // Update creator total earnings
      const cEarnings = await trx('creator_earnings').where({ creator_id: creatorId, coin_id: coinId }).first();
      if (cEarnings) {
        await trx('creator_earnings').where({ id: cEarnings.id }).update({
          total_earned: parseFloat(cEarnings.total_earned || 0) + parseFloat(creatorFeeUsd),
          unclaimed: parseFloat(cEarnings.unclaimed || 0) + parseFloat(creatorFeeUsd)
        });
      } else {
        await trx('creator_earnings').insert({
          creator_id: creatorId,
          coin_id: coinId,
          total_earned: creatorFeeUsd,
          total_claimed: 0,
          unclaimed: creatorFeeUsd
        });
      }
    }
    
    // 6. Update referral_earnings
    const userRow = await trx('users').where({ id: userId }).first();
    let referrerId = null;
    if (userRow?.referred_by_code) {
      const referrer = await trx('users').where({ referral_code: userRow.referred_by_code }).first();
      if (referrer) {
        referrerId = referrer.id;
      }
    }

    if (referrerId) {
      const referralFeeUsd = req.body.referralFeeUsd ? parseFloat(req.body.referralFeeUsd) : (parseFloat(usdValue || 0) * 0.005);
      if (referralFeeUsd > 0) {
        await trx('referral_earnings').insert({
          referrer_id: referrerId,
          referee_id: userId,
          trade_id: newTrade.id,
          amount_usd: referralFeeUsd
        });
        
        // Optionally update the referral status to REWARDED
        await trx('referrals')
          .where({ referrer_id: referrerId, referee_id: userId })
          .update({
             status: 'REWARDED',
             reward_usd: trx.raw('reward_usd + ?', [referralFeeUsd]),
             rewarded_at: trx.fn.now()
          });
      }
    }

    // 7. Update OHLCV charts
    await updateChartData(trx, coinId, parseFloat(price), parseFloat(usdValue || 0));

    // Commit transaction
    await trx.commit();

    return res.json({ success: true, tradeId: newTrade.id });
  } catch (error: any) {
    await trx.rollback();
    console.error('Error recording swap:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
}

export async function getTradesByCoin(req: Request, res: Response) {
  try {
    const { coinId } = req.params;
    const limit = Math.min(Number(req.query.limit || 50), 200);
    const offset = Number(req.query.offset || 0);

    const trades = await knex('trades')
      .leftJoin('users', 'trades.user_id', 'users.id')
      .select(
        'trades.id',
        'trades.type',
        'trades.price',
        'trades.usd_value',
        'trades.input_amount',
        'trades.output_amount',
        'trades.tx_hash',
        'trades.created_at',
        'users.username as maker_name',
        'users.profile_image_url as maker_avatar',
        'users.id as maker_id',
        knex.raw('(SELECT address FROM wallets WHERE user_id = users.id ORDER BY is_primary DESC, id ASC LIMIT 1) as maker_wallet')
      )
      .where('trades.coin_id', coinId)
      .orderBy('trades.created_at', 'desc')
      .limit(limit)
      .offset(offset);

    const formattedTrades = trades.map((t: any) => {
      const solAmount = t.type === 'buy' ? t.input_amount : t.output_amount;
      const tokenAmount = t.type === 'buy' ? t.output_amount : t.input_amount;
      return {
        ...t,
        sol_amount: solAmount,
        token_amount: tokenAmount,
      };
    });

    res.json({ success: true, items: formattedTrades });
  } catch (e: any) {
    console.error('getTradesByCoin error:', e?.message || e);
    res.status(500).json({ success: false, error: 'Failed to load trades for coin' });
  }
}