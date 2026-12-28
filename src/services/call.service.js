// ============================================
// Call Service — Complete
// File: src/services/call.service.js
// ============================================

const { prisma } = require('../config/database');
const AppError = require('../utils/AppError');
const helpers = require('../utils/helpers');
const WalletService = require('./wallet.service');
const { logInfo, logError } = require('../utils/logger');

let CallStatus = {
  INITIATED: 'INITIATED',
  CONNECTED: 'CONNECTED',
  ENDED: 'ENDED',
  MISSED: 'MISSED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
  FAILED: 'FAILED',
};
let CallType = { VOICE: 'VOICE', VIDEO: 'VIDEO' };
let PaymentStatus = {
  PENDING: 'PENDING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
};

try {
  const enums = require('../common/enums');
  if (enums.CallStatus) CallStatus = enums.CallStatus;
  if (enums.CallType) CallType = enums.CallType;
  if (enums.PaymentStatus) PaymentStatus = enums.PaymentStatus;
} catch (e) {
  console.log('Could not load enums, using defaults');
}

const DEFAULT_VOICE_RATE = 10;
const DEFAULT_VIDEO_RATE = 20;
const DEFAULT_MIN_COINS_VIDEO = 50;
const DEFAULT_GIRL_PERCENT = 50;

class CallService {
  static async getSettingNumber(key, fallback) {
    try {
      const s = await prisma.setting.findUnique({ where: { key } });
      if (!s) return fallback;
      const val = s.value;
      if (typeof val === 'number') return val;
      if (typeof val === 'string') return Number(val) || fallback;
      if (val && typeof val === 'object' && val.value !== undefined) {
        return Number(val.value) || fallback;
      }
      return fallback;
    } catch {
      return fallback;
    }
  }

  static async getCallRates() {
    const [voiceRate, videoRate, minCoinsForVideo] = await Promise.all([
      this.getSettingNumber('COIN_VOICE_COST_PER_MINUTE', DEFAULT_VOICE_RATE),
      this.getSettingNumber('COIN_VIDEO_COST_PER_MINUTE', DEFAULT_VIDEO_RATE),
      this.getSettingNumber('CALL_MIN_COINS_FOR_VIDEO', DEFAULT_MIN_COINS_VIDEO),
    ]);
    return { voiceRate, videoRate, minCoinsForVideo };
  }

  static async initiateCall(
    callerId,
    receiverId,
    type = CallType.VOICE,
    quality = 'MEDIUM'
  ) {
    if (!receiverId) throw AppError.badRequest('Receiver ID required');
    if (callerId === receiverId) {
      throw AppError.badRequest('Cannot call yourself');
    }

    const receiver = await prisma.user.findUnique({ where: { id: receiverId } });
    if (!receiver || !receiver.isActive || receiver.deletedAt) {
      throw AppError.notFound('Receiver not found or inactive');
    }

    const blocked = await prisma.blockedUser.findFirst({
      where: {
        OR: [
          { userId: callerId, blockedId: receiverId },
          { userId: receiverId, blockedId: callerId },
        ],
        deletedAt: null,
      },
    });
    if (blocked) throw AppError.forbidden('Cannot call this user');

    const rates = await this.getCallRates();
    const coinRate = type === CallType.VIDEO ? rates.videoRate : rates.voiceRate;

    const wallet = await WalletService.getWallet(callerId);
    if (wallet.coins < coinRate) {
      throw AppError.badRequest(
        `Insufficient coins. Need ${coinRate}, have ${wallet.coins}`
      );
    }

    if (
      type === CallType.VIDEO &&
      rates.minCoinsForVideo > 0 &&
      wallet.coins < rates.minCoinsForVideo
    ) {
      throw AppError.badRequest(
        `Minimum ${rates.minCoinsForVideo} coins required for video call`
      );
    }

    const activeCall = await prisma.call.findFirst({
      where: {
        OR: [
          { callerId: { in: [callerId, receiverId] } },
          { receiverId: { in: [callerId, receiverId] } },
        ],
        status: { in: [CallStatus.INITIATED, CallStatus.CONNECTED] },
        deletedAt: null,
      },
    });
    if (activeCall) throw AppError.conflict('User is already in a call');

    const call = await prisma.call.create({
      data: {
        callerId,
        receiverId,
        type,
        quality,
        status: CallStatus.INITIATED,
        coinRate,
        startedAt: new Date(),
        paymentStatus: PaymentStatus.PENDING,
      },
      include: {
        caller: { select: { id: true, name: true, profileImage: true } },
        receiver: { select: { id: true, name: true, profileImage: true } },
      },
    });

    logInfo(`Call created: ${call.id} (${type})`);
    return call;
  }

  static async acceptCall(callId, userId) {
    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (!call || call.deletedAt) throw AppError.notFound('Call not found');
    if (call.receiverId !== userId) {
      throw AppError.forbidden('Only receiver can accept');
    }
    if (call.status !== CallStatus.INITIATED) {
      throw AppError.badRequest(`Cannot accept call in ${call.status} state`);
    }

    return prisma.call.update({
      where: { id: callId },
      data: { status: CallStatus.CONNECTED, startedAt: new Date() },
    });
  }

  static async rejectCall(callId, userId) {
    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (!call || call.deletedAt) throw AppError.notFound('Call not found');
    if (call.receiverId !== userId) {
      throw AppError.forbidden('Only receiver can reject');
    }
    if (call.status !== CallStatus.INITIATED) {
      throw AppError.badRequest('Call already handled');
    }

    return prisma.call.update({
      where: { id: callId },
      data: {
        status: CallStatus.REJECTED,
        endedAt: new Date(),
        endedById: userId,
      },
    });
  }

  static async cancelCall(callId, userId) {
    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (!call || call.deletedAt) throw AppError.notFound('Call not found');
    if (call.callerId !== userId) {
      throw AppError.forbidden('Only caller can cancel');
    }
    if (call.status !== CallStatus.INITIATED) {
      throw AppError.badRequest('Call already answered or ended');
    }

    return prisma.call.update({
      where: { id: callId },
      data: {
        status: CallStatus.CANCELLED,
        endedAt: new Date(),
        endedById: userId,
      },
    });
  }

  static async markAsMissed(callId) {
    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (!call) return null;
    if (call.status !== CallStatus.INITIATED) return call;

    return prisma.call.update({
      where: { id: callId },
      data: { status: CallStatus.MISSED, endedAt: new Date() },
    });
  }

  static async endCall(callId, userId) {
    const call = await prisma.call.findUnique({
      where: { id: callId },
      include: { caller: true, receiver: true },
    });
    if (!call) throw AppError.notFound('Call not found');
    if (call.callerId !== userId && call.receiverId !== userId) {
      throw AppError.forbidden('Not authorized');
    }

    if (
      [
        CallStatus.ENDED,
        CallStatus.MISSED,
        CallStatus.REJECTED,
        CallStatus.CANCELLED,
        CallStatus.FAILED,
      ].includes(call.status)
    ) {
      return call;
    }

    let durationSec = 0;
    let minutes = 0;
    let rawCost = 0;

    if (call.status === CallStatus.CONNECTED && call.startedAt) {
      durationSec = Math.max(
        1,
        Math.round((Date.now() - new Date(call.startedAt).getTime()) / 1000)
      );
      minutes = Math.max(1, Math.ceil(durationSec / 60));
      rawCost = minutes * (call.coinRate || 0);
    }

    const girlPercent = await this.getSettingNumber(
      'CHAT_GIRL_EARNING_PERCENT',
      DEFAULT_GIRL_PERCENT
    );

    const result = await prisma.$transaction(async (tx) => {
      let cost = 0;

      if (rawCost > 0) {
        const callerWallet = await tx.wallet.findUnique({
          where: { userId: call.callerId },
        });
        const available = callerWallet?.coins || 0;
        cost = Math.min(available, rawCost);

        if (cost > 0) {
          const updatedCaller = await tx.wallet.update({
            where: { userId: call.callerId },
            data: {
              coins: { decrement: cost },
              totalSpent: { increment: cost },
            },
          });

          await tx.transaction.create({
            data: {
              userId: call.callerId,
              type: 'DEBIT',
              category:
                call.type === CallType.VIDEO ? 'VIDEO_CALL' : 'VOICE_CALL',
              amount: 0,
              coins: cost,
              description: `${call.type} call (${minutes} min)`,
              status: PaymentStatus.COMPLETED,
              balanceAfter: updatedCaller.balance,
              coinsAfter: updatedCaller.coins,
              referenceId: call.id,
              referenceModel: 'Call',
            },
          });

          const receiverCoins = Math.floor((cost * girlPercent) / 100);

          if (receiverCoins > 0) {
            const updatedReceiver = await tx.wallet.upsert({
              where: { userId: call.receiverId },
              update: {
                coins: { increment: receiverCoins },
                totalEarned: { increment: receiverCoins },
              },
              create: {
                userId: call.receiverId,
                coins: receiverCoins,
                totalEarned: receiverCoins,
              },
            });

            await tx.transaction.create({
              data: {
                userId: call.receiverId,
                type: 'CREDIT',
                category: 'CALL_EARNING',
                amount: 0,
                coins: receiverCoins,
                description: `Earning from ${call.type} call`,
                status: PaymentStatus.COMPLETED,
                balanceAfter: updatedReceiver.balance,
                coinsAfter: updatedReceiver.coins,
                referenceId: call.id,
                referenceModel: 'Call',
              },
            });

            await tx.user.update({
              where: { id: call.receiverId },
              data: { totalCoins: { increment: receiverCoins } },
            });
          }

          await tx.user.update({
            where: { id: call.callerId },
            data: {
              totalCoins: { decrement: cost },
              totalCalls: { increment: 1 },
            },
          });
        }
      }

      return tx.call.update({
        where: { id: callId },
        data: {
          status: CallStatus.ENDED,
          endedAt: new Date(),
          duration: durationSec,
          cost,
          endedById: userId,
          paymentStatus: PaymentStatus.COMPLETED,
        },
      });
    });

    logInfo(
      `Call ended: ${callId}, duration=${durationSec}s, cost=${result.cost}`
    );
    return result;
  }

  static async getCallHistory(
    userId,
    { page = 1, limit = 20, type, status } = {}
  ) {
    const where = {
      OR: [{ callerId: userId }, { receiverId: userId }],
      deletedAt: null,
    };
    if (type) where.type = type;
    if (status) where.status = status;

    const skip = (page - 1) * limit;

    const [calls, total] = await Promise.all([
      prisma.call.findMany({
        where,
        include: {
          caller: { select: { id: true, name: true, profileImage: true } },
          receiver: { select: { id: true, name: true, profileImage: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.call.count({ where }),
    ]);

    return {
      data: calls,
      pagination: helpers.buildPagination(page, limit, total),
    };
  }

  static async getActiveCall(userId) {
    return prisma.call.findFirst({
      where: {
        OR: [{ callerId: userId }, { receiverId: userId }],
        status: { in: [CallStatus.INITIATED, CallStatus.CONNECTED] },
        deletedAt: null,
      },
      include: {
        caller: { select: { id: true, name: true, profileImage: true } },
        receiver: { select: { id: true, name: true, profileImage: true } },
      },
    });
  }

  static async getMissedCalls(userId) {
    return prisma.call.findMany({
      where: {
        receiverId: userId,
        status: CallStatus.MISSED,
        deletedAt: null,
      },
      include: {
        caller: { select: { id: true, name: true, profileImage: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  static async getCallStats(userId) {
    const [total, outgoing, incoming, missed, agg] = await Promise.all([
      prisma.call.count({
        where: {
          OR: [{ callerId: userId }, { receiverId: userId }],
          deletedAt: null,
        },
      }),
      prisma.call.count({ where: { callerId: userId, deletedAt: null } }),
      prisma.call.count({ where: { receiverId: userId, deletedAt: null } }),
      prisma.call.count({
        where: {
          receiverId: userId,
          status: CallStatus.MISSED,
          deletedAt: null,
        },
      }),
      prisma.call.aggregate({
        where: { callerId: userId, deletedAt: null },
        _sum: { duration: true, cost: true },
      }),
    ]);

    return {
      total,
      outgoing,
      incoming,
      missed,
      totalDurationSec: agg._sum.duration || 0,
      totalSpentCoins: agg._sum.cost || 0,
    };
  }

  static async checkVideoEligibility(userId) {
    const wallet = await WalletService.getWallet(userId);
    const rates = await this.getCallRates();
    const minRequired = rates.minCoinsForVideo || DEFAULT_MIN_COINS_VIDEO;
    return {
      eligible: wallet.coins >= minRequired,
      coins: wallet.coins,
      minRequired,
    };
  }

  static async getCallById(callId, userId) {
    const call = await prisma.call.findUnique({
      where: { id: callId },
      include: {
        caller: { select: { id: true, name: true, profileImage: true } },
        receiver: { select: { id: true, name: true, profileImage: true } },
      },
    });
    if (!call || call.deletedAt) throw AppError.notFound('Call not found');
    if (call.callerId !== userId && call.receiverId !== userId) {
      throw AppError.forbidden('Not authorized');
    }
    return call;
  }

  static async saveRecording(callId, userId, { url, duration, size }) {
    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (!call) throw AppError.notFound('Call not found');
    if (call.callerId !== userId && call.receiverId !== userId) {
      throw AppError.forbidden('Not authorized');
    }

    return prisma.call.update({
      where: { id: callId },
      data: { recordingUrl: url, recordingSize: size || null },
    });
  }

  static async updateCallRates({ voiceRate, videoRate, minCoinsForVideo }) {
    const upsertSetting = async (key, value) => {
      if (value === undefined || value === null) return;
      await prisma.setting.upsert({
        where: { key },
        update: { value },
        create: {
          key,
          value,
          type: 'NUMBER',
          category: 'CALLS',
          description: key,
        },
      });
    };

    await upsertSetting('COIN_VOICE_COST_PER_MINUTE', voiceRate);
    await upsertSetting('COIN_VIDEO_COST_PER_MINUTE', videoRate);
    await upsertSetting('CALL_MIN_COINS_FOR_VIDEO', minCoinsForVideo);

    return this.getCallRates();
  }
}

module.exports = CallService;