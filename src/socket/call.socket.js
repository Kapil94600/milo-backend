// ============================================
// Call Socket Handlers — V4 (chat message + timeout)
// File: src/socket/call.socket.js
// ============================================

console.log('CALL_SOCKET_V4_LOADED - timestamp:', new Date().toISOString());

const { prisma } = require('../config/database');
const CallService = require('../services/call.service');
const { logInfo, logError } = require('../utils/logger');
const { SOCKET_EVENTS, CallStatus } = require('../common/constants');

const MISSED_TIMEOUT_MS = 25000;
const pendingMissTimers = new Map();
const messageAddedForCalls = new Set(); // prevent duplicate message per call

// ============================================
// Add call record message to chat
// ============================================
const addCallMessageToChat = async (call, io) => {
  try {
    if (!call?.id) return;
    if (messageAddedForCalls.has(call.id)) {
      console.log(`Call message already added for: ${call.id}`);
      return;
    }
    messageAddedForCalls.add(call.id);

    // Find or create direct chat
    let chat = await prisma.chat.findFirst({
      where: {
        type: 'DIRECT',
        AND: [
          { participants: { some: { userId: call.callerId } } },
          { participants: { some: { userId: call.receiverId } } },
        ],
      },
      include: { participants: true },
    });

    if (!chat) {
      chat = await prisma.chat.create({
        data: {
          type: 'DIRECT',
          lastMessageAt: new Date(),
          participants: {
            create: [
              { userId: call.callerId },
              { userId: call.receiverId },
            ],
          },
        },
        include: { participants: true },
      });
      console.log(`Chat created for call: ${chat.id}`);
    }

    // Build message content
    const typeLower = (call.type || 'voice').toLowerCase();
    const durationSec = call.duration || 0;
    const durationMin = Math.max(1, Math.ceil(durationSec / 60));

    let content = '';
    if (call.status === 'MISSED' || call.status === 'CANCELLED') {
      content = `📞 Missed ${typeLower} call`;
    } else if (call.status === 'REJECTED') {
      content = `📞 ${typeLower} call declined`;
    } else if (call.status === 'ENDED' && durationSec > 0) {
      content = `📞 ${typeLower} call · ${durationMin} min`;
    } else if (call.status === 'ENDED' && durationSec === 0) {
      content = `📞 Missed ${typeLower} call`;
    } else {
      return;
    }

    // Create message
    const message = await prisma.message.create({
      data: {
        chatId: chat.id,
        senderId: call.callerId,
        content,
        type: 'TEXT',
      },
      include: {
        sender: { select: { id: true, name: true, profileImage: true } },
      },
    });

    // Update chat lastMessageAt
    await prisma.chat.update({
      where: { id: chat.id },
      data: { lastMessageAt: new Date() },
    });

    // Emit CHAT_MESSAGE to chat room
    io.to(`chat:${chat.id}`).emit(SOCKET_EVENTS.CHAT_MESSAGE, message);

    // Emit CHAT_NEW_MESSAGE to each participant (updates chat list)
    chat.participants.forEach((p) => {
      io.to(`user:${p.userId}`).emit(SOCKET_EVENTS.CHAT_NEW_MESSAGE, {
        chatId: chat.id,
        message,
      });
    });

    logInfo(`Call message added to chat: ${chat.id} -> ${content}`);
  } catch (e) {
    console.log('Call message error:', e?.message, e?.stack);
  }
};

// ============================================
// Register Call Handlers
// ============================================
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

      logInfo(`CALL_INITIATE received`, {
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

        logInfo(`Incoming event sent to receiver: ${receiverId}`);
      } else {
        logInfo(`Receiver offline (will timeout): ${receiverId}`);
        socket.emit(SOCKET_EVENTS.CALL_USER_OFFLINE, { callId: call.id });
      }

      socket.emit(SOCKET_EVENTS.CALL_INITIATED, {
        callId: call.id,
        receiverId,
        type,
        quality,
        coinRate: call.coinRate,
        receiverOffline: !receiverSocketId,
      });

      // ✅ 25s timeout
      const timer = setTimeout(async () => {
        try {
          logInfo(`Timeout fired for call: ${call.id}`);
          const c = await CallService.markAsMissed(call.id);
          logInfo(`markAsMissed result: ${c?.status}`);

          if (c && c.status === CallStatus.MISSED) {
            logInfo(`Call ${call.id} timed out — marked as missed`);
            socket.emit(SOCKET_EVENTS.CALL_MISSED, { callId: call.id });

            if (receiverSocketId) {
              io.to(receiverSocketId).emit(SOCKET_EVENTS.CALL_MISSED, {
                callId: call.id,
              });
            }

            // ✅ Add missed call message to chat
            await addCallMessageToChat(c, io);
          }
        } catch (e) {
          console.log('MISSED TIMER ERROR:', e?.message || e);
        }
        pendingMissTimers.delete(call.id);
      }, MISSED_TIMEOUT_MS);

      pendingMissTimers.set(call.id, timer);
      logInfo(`Call initiated via socket: ${call.id}`);
    } catch (error) {
      console.log('CALL_INITIATE ERROR:', error?.message || error);
      console.log('STACK:', error?.stack);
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

      logInfo(`Call accepted via socket: ${callId}`);
    } catch (error) {
      console.log('CALL_ACCEPT ERROR:', error?.message || error);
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

      const call = await CallService.rejectCall(callId, userId);

      const callerSocketId = getUserSocketId(callerId);
      if (callerSocketId) {
        io.to(callerSocketId).emit(SOCKET_EVENTS.CALL_REJECTED, {
          callId,
          receiverId: userId,
        });
      }

      logInfo(`Call rejected via socket: ${callId}`);

      // ✅ Add declined message to chat
      await addCallMessageToChat(call, io);
    } catch (error) {
      console.log('CALL_REJECT ERROR:', error?.message || error);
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

      // ✅ Add call message to chat
      await addCallMessageToChat(call, io);
    } catch (error) {
      console.log('CALL_END ERROR:', error?.message || error);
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

      const call = await CallService.cancelCall(callId, userId);

      const receiverSocketId = getUserSocketId(receiverId);
      if (receiverSocketId) {
        io.to(receiverSocketId).emit(SOCKET_EVENTS.CALL_CANCELLED, {
          callId,
          callerId: userId,
        });
      }

      // ✅ Add missed message to chat
      await addCallMessageToChat(call, io);
    } catch (error) {
      console.log('CALL_CANCEL ERROR:', error?.message || error);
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