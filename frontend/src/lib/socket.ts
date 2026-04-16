import { io, Socket } from 'socket.io-client';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

let socket: Socket | null = null;

export function getSocket(): Socket {
  if (!socket) {
    socket = io(API_URL, {
      autoConnect: false,
      transports: ['websocket', 'polling'],
    });
  }
  return socket;
}

export function connectSocket(userId: string, role: string): Socket {
  const s = getSocket();

  if (!s.connected) {
    s.connect();
  }

  s.emit('join:agent', userId);

  if (role === 'supervisor' || role === 'admin') {
    s.emit('join:supervisor');
  }

  return s;
}

export function disconnectSocket(): void {
  if (socket?.connected) {
    socket.disconnect();
  }
}
