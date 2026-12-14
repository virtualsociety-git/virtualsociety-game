import { TopperId, VehicleId } from '../game/types';
import {
  ChatMessage,
  RankedMatchStatus,
  RemotePlayerState,
  Web3Identity,
  WsConnectionStatus,
} from './types';

export interface MultiplayerCallbacks {
  onStatusChange?: (status: WsConnectionStatus) => void;
  onPlayersChange?: (players: RemotePlayerState[]) => void;
  onChatHistory?: (messages: ChatMessage[]) => void;
  onChatMessage?: (message: ChatMessage) => void;
  onMatchStatus?: (status: RankedMatchStatus | null) => void;
}

export interface LocalPlayerBroadcast {
  roomLevel: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  speed: number;
  vehicleId: VehicleId;
  topperId: TopperId;
  isBoosting: boolean;
  score: number;
  deliveredCount: number;
}

class VirtualSocietyMultiplayerClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private identity: Web3Identity | null = null;
  private lastStateEmit = 0;
  private lastRoomLevel = 1;
  private lastVehicleId: VehicleId = VehicleId.ClassicVan;
  private lastTopperId: TopperId = TopperId.Beacon;
  private isAuthenticated = false;
  private pendingRunStartLevel: number | null = null;
  private disposed = false;

  // Fast mutable map read directly inside GameCanvas RAF loop
  public readonly remotePlayers = new Map<string, RemotePlayerState>();
  private callbacks: MultiplayerCallbacks = {};

  public setCallbacks(cb: MultiplayerCallbacks) {
    this.callbacks = cb;
  }

  public connect(identity: Web3Identity | null, roomLevel: number = 1) {
    this.disposed = false;
    this.identity = identity;
    this.lastRoomLevel = roomLevel;

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (identity) {
        this.sendAuth(identity);
      }
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
      return;
    }

    this.openSocket();
  }

  public updateIdentity(
    identity: Web3Identity | null,
    roomLevel: number,
    vehicleId: VehicleId,
    topperId: TopperId,
  ) {
    const prevId = this.identity?.id ?? null;
    this.identity = identity;
    this.lastRoomLevel = roomLevel;
    this.lastVehicleId = vehicleId;
    this.lastTopperId = topperId;

    if (!identity) {
      this.isAuthenticated = false;
      this.pendingRunStartLevel = null;
      this.callbacks.onMatchStatus?.(null);
      if (prevId && this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.sendJson({ type: 'logout' });
      }
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendAuth(identity);
    } else if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.connect(identity, roomLevel);
    }
  }

  public notifyRunStart(roomLevel: number) {
    this.lastRoomLevel = roomLevel;
    if (this.isAuthenticated && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.pendingRunStartLevel = null;
      this.sendJson({
        type: 'run:start',
        roomLevel,
      });
    } else {
      // Queue until auth:ok completes so instant "Enter Arena" click never drops run:start
      this.pendingRunStartLevel = roomLevel;
    }
  }

  private openSocket() {
    if (this.disposed || typeof window === 'undefined') return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws`;
    this.callbacks.onStatusChange?.('connecting');

    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        this.reconnectAttempt = 0;
        this.callbacks.onStatusChange?.('connected');
        if (this.identity) {
          this.sendAuth(this.identity);
        }
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          this.handleMessage(msg);
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onclose = () => {
        this.isAuthenticated = false;
        this.callbacks.onStatusChange?.('disconnected');
        if (!this.disposed) {
          const delay = Math.min(8000, 1000 * Math.pow(1.6, this.reconnectAttempt));
          this.reconnectAttempt += 1;
          this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
        }
      };

      socket.onerror = () => {
        // onclose handles reconnect
      };
    } catch {
      this.callbacks.onStatusChange?.('disconnected');
    }
  }

  private sendAuth(identity: Web3Identity) {
    this.sendJson({
      type: 'auth',
      token: identity.token,
      roomLevel: this.lastRoomLevel,
      vehicleId: this.lastVehicleId,
      topperId: this.lastTopperId,
    });
  }

  private handleMessage(msg: Record<string, unknown>) {
    const type = msg.type;
    const selfId = this.identity?.id ?? null;

    if (type === 'auth:error') {
      this.isAuthenticated = false;
      this.callbacks.onMatchStatus?.(null);
      return;
    }

    if (type === 'init' || type === 'auth:ok') {
      if (type === 'auth:ok') {
        this.isAuthenticated = true;
        if (this.pendingRunStartLevel !== null) {
          const queuedLvl = this.pendingRunStartLevel;
          this.pendingRunStartLevel = null;
          this.sendJson({ type: 'run:start', roomLevel: queuedLvl });
        }
      }
      if (Array.isArray(msg.players)) {
        this.remotePlayers.clear();
        for (const p of msg.players as RemotePlayerState[]) {
          if (p && p.id && p.id !== selfId) {
            this.remotePlayers.set(p.id, p);
          }
        }
        this.emitRoster();
      }
      if (type === 'init' && Array.isArray(msg.chatHistory)) {
        this.callbacks.onChatHistory?.(msg.chatHistory as ChatMessage[]);
      }
      return;
    }

    if (type === 'player:joined' && msg.player) {
      const p = msg.player as RemotePlayerState;
      if (p.id !== selfId) {
        this.remotePlayers.set(p.id, p);
        this.emitRoster();
      }
      return;
    }

    if (type === 'player:state' && msg.player) {
      const p = msg.player as RemotePlayerState;
      if (p.id !== selfId) {
        const prev = this.remotePlayers.get(p.id);
        this.remotePlayers.set(p.id, p);
        if (
          !prev ||
          prev.displayName !== p.displayName ||
          prev.roomLevel !== p.roomLevel ||
          prev.domainVerified !== p.domainVerified
        ) {
          this.emitRoster();
        }
      }
      return;
    }

    if (type === 'player:emote' && typeof msg.playerId === 'string') {
      const existing = this.remotePlayers.get(msg.playerId);
      if (existing) {
        existing.emote = typeof msg.emote === 'string' ? msg.emote : null;
        existing.emoteExpiresAt =
          typeof msg.emoteExpiresAt === 'number' ? msg.emoteExpiresAt : 0;
      }
      return;
    }

    if (type === 'player:left' && typeof msg.playerId === 'string') {
      if (this.remotePlayers.delete(msg.playerId)) {
        this.emitRoster();
      }
      return;
    }

    if (type === 'room:match_status' && msg.status) {
      this.callbacks.onMatchStatus?.(msg.status as RankedMatchStatus);
      return;
    }

    if (type === 'chat:message' && msg.message) {
      this.callbacks.onChatMessage?.(msg.message as ChatMessage);
    }
  }

  private emitRoster() {
    this.callbacks.onPlayersChange?.(Array.from(this.remotePlayers.values()));
  }

  public sendPlayerState(state: LocalPlayerBroadcast) {
    if (!this.identity || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    if (now - this.lastStateEmit < 65) return;
    this.lastStateEmit = now;
    this.lastRoomLevel = state.roomLevel;
    this.lastVehicleId = state.vehicleId;
    this.lastTopperId = state.topperId;
    this.sendJson({
      type: 'state',
      ...state,
    });
  }

  public sendChat(text: string, channel: 'global' | 'district' = 'global') {
    if (!this.identity || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const cleaned = text.trim();
    if (!cleaned) return;
    this.sendJson({
      type: 'chat',
      channel,
      text: cleaned,
    });
  }

  public sendEmote(emote: string) {
    if (!this.identity || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.sendJson({
      type: 'emote',
      emote,
    });
  }

  private sendJson(payload: unknown) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  public disconnect() {
    this.disposed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.remotePlayers.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}

export const multiplayerClient = new VirtualSocietyMultiplayerClient();
