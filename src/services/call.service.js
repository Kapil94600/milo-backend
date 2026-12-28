// ============================================
// Call Socket Handlers — FIXED (offline → timeout)
// File: src/socket/call.socket.js
// ============================================

console.log('🚀 CALL_SOCKET_V3_LOADED - timestamp:', new Date().toISOString());

const CallService = require('../services/call.service');
const { logInfo, logError } = require('../utils/logger');
const { SOCKET_EVENTS, CallStatus } = require('../common/constants');

// ✅ 25 seconds ringing, then auto-end as missed
const MISSED_TIMEOUT_MS = 25000;
const pendingMissTimers = new Map();

const registerCallHandlers = (io, socket, helpers = {}) => {
  const userId = socket.data.userId;
  const user = socket.data.user;
  const { getUserSocketId } = helpers;

  // ============================================
  // INITIATE CALL
  // ============================================
  socket.on(SOCKET_EVENTS.CALL_INITIATE, async (data) => {
    try {
      const { receiverId, type = 'VOICE', quality = 'MEDIUM' } = data || {};

      logInfo(`📞 CALL_INITIATE received`, {
        callerId: userId,
        receiverId,
        type,
        quality,
      });

      const call = await CallService.initiateCall(
        userId,
        receiverId,
        type,
        quality
      );

      const receiverSocketId = getUserSocketId(receiverId);

      if (receiverSocketId) {
        // ✅ Receiver ONLINE — send incoming event
        const incomingEvent =
          type === 'VIDEO'
            ? SOCKET_EVENTS.CALL_VIDEO_INCOMING
            : SOCKET_EVENTS.CALL_VOICE_INCOMING;

        io.to(receiverSocketId).emit(incomingEvent, {
          callId: call.id,
          callerId: userId,
          callerName: user.name,
          callerImage: user.profileImage,
          type,
          quality,
        });

        logInfo(`📞 Incoming event sent to receiver: ${receiverId}`);
      } else {
        // ✅ Receiver OFFLINE — still let it ring, don't end
        logInfo(`📞 Receiver offline (will timeout): ${receiverId}`);
        socket.emit(SOCKET_EVENTS.CALL_USER_OFFLINE, { callId: call.id });
      }

      // ✅ ALWAYS notify caller with CALL_INITIATED
      socket.emit(SOCKET_EVENTS.CALL_INITIATED, {
        callId: call.id,
        receiverId,
        type,
        quality,
        coinRate: call.coinRate,
        receiverOffline: !receiverSocketId,
      });

      // ✅ ALWAYS set missed timer (even for offline)
      const timer = setTimeout(async () => {
        try {
          const c = await CallService.markAsMissed(call.id);
          if (c && c.status === CallStatus.MISSED) {
            logInfo(`📞 Call ${call.id} timed out — marked as missed`);

            // Notify caller
            socket.emit(SOCKET_EVENTS.CALL_MISSED, { callId: call.id });

            // Notify receiver if online
            if (receiverSocketId) {
              io.to(receiverSocketId).emit(SOCKET_EVENTS.CALL_MISSED, {
                callId: call.id,
              });
            }
          }
        } catch (e) {
          console.log('🔴 MISSED TIMER ERROR:', e?.message || e);
        }
        pendingMissTimers.delete(call.id);
      }, MISSED_TIMEOUT_MS);

      pendingMissTimers.set(call.id, timer);

      logInfo(`✅ Call initiated via socket: ${call.id}`);
    } catch (error) {
      console.log('🔴 CALL_INITIATE ERROR:', error?.message || error);
      console.log('🔴 STACK:', error?.stack);
      console.log('🔴 CALLER:', userId, '→ RECEIVER:', data?.receiverId);
      logError(error, {
        context: 'CALL_INITIATE',
        callerId: userId,
        receiverId: data?.receiverId,
      });
      socket.emit(SOCKET_EVENTS.ERROR, {
        event: SOCKET_EVENTS.CALL_INITIATE,
        message: error.message || 'Could not initiate call',
      });
    }
  });

  // ============================================
  // ACCEPT CALL
  // ============================================
  socket.on(SOCKET_EVENTS.CALL_ACCEPT, async (data) => {
    try {
      const { callId, callerId } = data || {};

      if (pendingMissTimers.has(callId)) {
        clearTimeout(pendingMissTimers.get(callId));
        pendingMissTimers.delete(callId);
      }

      await CallService.acceptCall(callId, userId);

      const callerSocketId = getUserSocketId(callerId);
      if (callerSocketId) {
        io.to(callerSocketId).emit(SOCKET_EVENTS.CALL_ACCEPTED, {
          callId,
          receiverId: userId,
        });
      }

      logInfo(`✅ Call accepted via socket: ${callId}`);
    } catch (error) {
      console.log('🔴 CALL_ACCEPT ERROR:', error?.message || error);
      logError(error, { context: 'CALL_ACCEPT', userId, callId: data?.callId });
      socket.emit(SOCKET_EVENTS.ERROR, { message: error.message });
    }
  });

  // ============================================
  // REJECT CALL
  // ============================================
  socket.on(SOCKET_EVENTS.CALL_REJECT, async (data) => {
    try {
      const { callId, callerId } = data || {};

      if (pendingMissTimers.has(callId)) {
        clearTimeout(pendingMissTimers.get(callId));
        pendingMissTimers.delete(callId);
      }

      await CallService.rejectCall(callId, userId);

      const callerSocketId = getUserSocketId(callerId);
      if (callerSocketId) {
        io.to(callerSocketId).emit(SOCKET_EVENTS.CALL_REJECTED, {
          callId,
          receiverId: userId,
        });
      }

      logInfo(`Call rejected via socket: ${callId}`);
    } catch (error) {
      console.log('🔴 CALL_REJECT ERROR:', error?.message || error);
      logError(error, { context: 'CALL_REJECT', userId, callId: data?.callId });
      socket.emit(SOCKET_EVENTS.ERROR, { message: error.message });
    }
  });

  // ============================================
  // END CALL
  // ============================================
  socket.on(SOCKET_EVENTS.CALL_END, async (data) => {
    try {
      const { callId, targetUserId } = data || {};

      if (pendingMissTimers.has(callId)) {
        clearTimeout(pendingMissTimers.get(callId));
        pendingMissTimers.delete(callId);
      }

      const call = await CallService.endCall(callId, userId);

      const targetSocketId = getUserSocketId(targetUserId);
      if (targetSocketId) {
        io.to(targetSocketId).emit(SOCKET_EVENTS.CALL_ENDED, {
          callId,
          endedBy: userId,
          duration: call.duration,
          cost: call.cost,
        });
      }

      socket.emit(SOCKET_EVENTS.CALL_ENDED, {
        callId,
        endedBy: userId,
        duration: call.duration,
        cost: call.cost,
      });

      logInfo(`Call ended via socket: ${callId}`);
    } catch (error) {
      console.log('🔴 CALL_END ERROR:', error?.message || error);
      logError(error, { context: 'CALL_END', userId, callId: data?.callId });
      socket.emit(SOCKET_EVENTS.ERROR, { message: error.message });
    }
  });

  // ============================================
  // CANCEL CALL
  // ============================================
  socket.on(SOCKET_EVENTS.CALL_CANCEL, async (data) => {
    try {
      const { callId, receiverId } = data || {};

      if (pendingMissTimers.has(callId)) {
        clearTimeout(pendingMissTimers.get(callId));
        pendingMissTimers.delete(callId);
      }

      await CallService.cancelCall(callId, userId);

      const receiverSocketId = getUserSocketId(receiverId);
      if (receiverSocketId) {
        io.to(receiverSocketId).emit(SOCKET_EVENTS.CALL_CANCELLED, {
          callId,
          callerId: userId,
        });
      }
    } catch (error) {
      console.log('🔴 CALL_CANCEL ERROR:', error?.message || error);
      logError(error, { context: 'CALL_CANCEL', userId, callId: data?.callId });
    }
  });

  // ============================================
  // WEBRTC SIGNALING
  // ============================================
  socket.on(SOCKET_EVENTS.WEBRTC_OFFER, (data) => {
    const { targetUserId, offer, callId } = data || {};
    const targetSocketId = getUserSocketId(targetUserId);
    if (targetSocketId) {
      io.to(targetSocketId).emit(SOCKET_EVENTS.WEBRTC_OFFER, {
        from: userId,
        offer,
        callId,
      });
    }
  });

  socket.on(SOCKET_EVENTS.WEBRTC_ANSWER, (data) => {
    const { targetUserId, answer, callId } = data || {};
    const targetSocketId = getUserSocketId(targetUserId);
    if (targetSocketId) {
      io.to(targetSocketId).emit(SOCKET_EVENTS.WEBRTC_ANSWER, {
        from: userId,
        answer,
        callId,
      });
    }
  });

  socket.on(SOCKET_EVENTS.WEBRTC_ICE_CANDIDATE, (data) => {
    const { targetUserId, candidate, callId } = data || {};
    const targetSocketId = getUserSocketId(targetUserId);
    if (targetSocketId) {
      io.to(targetSocketId).emit(SOCKET_EVENTS.WEBRTC_ICE_CANDIDATE, {
        from: userId,
        candidate,
        callId,
      });
    }
  });
};

module.exports = { registerCallHandlers };