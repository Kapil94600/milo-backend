// ============================================
// Call Service — Complete
// File: src/services/call.service.js
// ============================================

const { prisma } = require('../config/database');
const AppError = require('../utils/AppError');
const helpers = require('../utils/helpers');
const WalletService = require('./wallet.service');
const { logInfo, logError } = require('../utils/logger');
const {
  CallStatus,
  CallType,
  PaymentStatus,
} = require('../common/enums');

const DEFAULT_VOICE_RATE = 10;
const DEFAULT_VIDEO_RATE = 20;
const DEFAULT_MIN_COINS_VIDEO = 50;
const DEFAULT_GIRL_PERCENT = 50;

class CallService {
  // ============================================
  // HELPER: read setting safely
  // ============================================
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

  // ============================================
  // 1. GET CALL RATES
  // ============================================
  static async getCallRates() {
    const [voiceRate, videoRate, minCoinsForVideo] = await Promise.all([
      this.getSettingNumber('COIN_VOICE_COST_PER_MINUTE', DEFAULT_VOICE_RATE),
      this.getSettingNumber('COIN_VIDEO_COST_PER_MINUTE', DEFAULT_VIDEO_RATE),
      this.getSettingNumber('CALL_MIN_COINS_FOR_VIDEO', DEFAULT_MIN_COINS_VIDEO),
    ]);
    return { voiceRate, videoRate, minCoinsForVideo };
  }

  // ============================================
  // 2. INITIATE CALL
  // ============================================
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

    const receiver = await prisma.user.findUnique({
      where: { id: receiverId },
    });
    if (!receiver || !receiver.isActive || receiver.deletedAt) {
      throw AppError.notFound('Receiver not found or inactive');
    }

    // Block check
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

    // Rates
    const rates = await this.getCallRates();
    const coinRate =
      type === CallType.VIDEO ? rates.videoRate : rates.voiceRate;

    // Wallet check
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

    // Busy check — koi active call na ho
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
    if (activeCall) {
      throw AppError.conflict('User is already in a call');
    }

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
        caller: {
          select: { id: true, name: true, profileImage: true },
        },
        receiver: {
          select: { id: true, name: true, profileImage: true },
        },
      },
    });

    logInfo(`📞 Call created: ${call.id} (${type})`);
    return call;
  }

  // ============================================
  // 3. ACCEPT CALL
  // ============================================
  static async acceptCall(callId, userId) {
    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (!call || call.deletedAt) throw AppError.notFound('Call not found');

    if (call.receiverId !== userId) {
      throw AppError.forbidden('Only receiver can accept');
    }
    if (call.status !== CallStatus.INITIATED) {
      throw AppError.badRequest(`Cannot accept call in ${call.status} state`);
    }

    const updated = await prisma.call.update({
      where: { id: callId },
      data: {
        status: CallStatus.CONNECTED,
        startedAt: new Date(),
      },
    });

    logInfo(`✅ Call connected: ${callId}`);
    return updated;
  }

  // ============================================
  // 4. REJECT CALL
  // ============================================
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

  // ============================================
  // 5. CANCEL CALL
  // ============================================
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

  // ============================================
  // 6. MARK AS MISSED
  // ============================================
  static async markAsMissed(callId) {
    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (!call) return null;
    if (call.status !== CallStatus.INITIATED) return call;

    return prisma.call.update({
      where: { id: callId },
      data: {
        status: CallStatus.MISSED,
        endedAt: new Date(),
      },
    });
  }

  // ============================================
  // 7. END CALL — billing ke saath
  // ============================================
  static async endCall(callId, userId) {
    const call = await prisma.call.findUnique({
      where: { id: callId },
      include: { caller: true, receiver: true },
    });
    if (!call) throw AppError.notFound('Call not found');

    if (call.callerId !== userId && call.receiverId !== userId) {
      throw AppError.forbidden('Not authorized');
    }

    // Already ended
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
              category: call.type === CallType.VIDEO ? 'VIDEO_CALL' : 'VOICE_CALL',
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

          // Receiver earning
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

            // If receiver is girl — update earnings
            const girl = await tx.girl.findUnique({
              where: { userId: call.receiverId },
            });
            if (girl) {
              const updateData = {
                earningsTotal: { increment: receiverCoins },
                earningsToday: { increment: receiverCoins },
                earningsThisWeek: { increment: receiverCoins },
                earningsThisMonth: { increment: receiverCoins },
                totalCoinsEarned: { increment: receiverCoins },
                totalCalls: { increment: 1 },
              };
              if (call.type === CallType.VOICE) {
                updateData.totalVoiceMins = { increment: minutes };
              }
              if (call.type === CallType.VIDEO) {
                updateData.totalVideoMins = { increment: minutes };
              }
              await tx.girl.update({
                where: { userId: call.receiverId },
                data: updateData,
              });
            }
          }

          // Caller stats
          const callerUpdate = {
            totalCoins: { decrement: cost },
            totalCalls: { increment: 1 },
          };
          if (call.type === CallType.VOICE) {
            callerUpdate.totalVoiceMins = { increment: minutes };
          }
          if (call.type === CallType.VIDEO) {
            callerUpdate.totalVideoMins = { increment: minutes };
          }
          await tx.user.update({
            where: { id: call.callerId },
            data: callerUpdate,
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

    logInfo(`📞 Call ended: ${callId}, duration=${durationSec}s, cost=${result.cost}`);
    return result;
  }

  // ============================================
  // 8. GET CALL HISTORY
  // ============================================
  static async getCallHistory(userId, { page = 1, limit = 20, type, status } = {}) {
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

  // ============================================
  // 9. GET ACTIVE CALL
  // ============================================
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

  // ============================================
  // 10. GET MISSED CALLS
  // ============================================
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

  // ============================================
  // 11. GET CALL STATS
  // ============================================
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
        where: { receiverId: userId, status: CallStatus.MISSED, deletedAt: null },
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

  // ============================================
  // 12. CHECK VIDEO ELIGIBILITY
  // ============================================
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

  // ============================================
  // 13. GET CALL BY ID
  // ============================================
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

  // ============================================
  // 14. SAVE RECORDING
  // ============================================
  static async saveRecording(callId, userId, { url, duration, size }) {
    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (!call) throw AppError.notFound('Call not found');
    if (call.callerId !== userId && call.receiverId !== userId) {
      throw AppError.forbidden('Not authorized');
    }

    return prisma.call.update({
      where: { id: callId },
      data: {
        recordingUrl: url,
        recordingSize: size || null,
      },
    });
  }

  // ============================================
  // 15. UPDATE CALL RATES (admin)
  // ============================================
  static async updateCallRates({ voiceRate, videoRate, minCoinsForVideo }) {
    const updates = [];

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