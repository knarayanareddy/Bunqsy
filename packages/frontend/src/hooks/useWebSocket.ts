import { useEffect, useRef, useState, useCallback } from 'react';
import { wsUrl } from '../lib/api.js';
import type { WSMessage, BUNQSYScore, OracleVote, OracleVerdict, InterventionPayload, DreamBriefingPayload, ScoreDeltaExplainPayload } from '@bunqsy/shared';

export interface WSState {
  connected: boolean;
  score: BUNQSYScore | null;
  scoreDelta: ScoreDeltaExplainPayload | null;
  votes: OracleVote[];
  verdict: OracleVerdict | null;
  intervention: InterventionPayload | null;
  dreamBriefing: DreamBriefingPayload | null;
  lastTick: string | null;
}

const INITIAL_STATE: WSState = {
  connected: false,
  score: null,
  scoreDelta: null,
  votes: [],
  verdict: null,
  intervention: null,
  dreamBriefing: null,
  lastTick: null,
};

export function useWebSocket(): WSState {
  const [state, setState] = useState<WSState>(INITIAL_STATE);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectDelay = useRef<number>(1000);
  const mountedRef = useRef(true);

  const connect = useCallback(() => {
    if (!mountedRef.current) return;
    const ws = new WebSocket(wsUrl('/ws'));
    wsRef.current = ws;

    ws.onopen = () => {
      if (wsRef.current !== ws || !mountedRef.current) return;
      reconnectDelay.current = 1000;
      setState(s => ({ ...s, connected: true }));
    };

    ws.onmessage = (event: MessageEvent<string>) => {
      if (wsRef.current !== ws || !mountedRef.current) return;
      let msg: WSMessage;
      try {
        const raw = JSON.parse(event.data) as { type?: unknown; payload?: unknown };
        if (!raw || typeof raw.type !== 'string') return;
        msg = raw as WSMessage;
      } catch {
        return;
      }

      setState(s => {
        switch (msg.type) {
          case 'score_update':
            return { ...s, score: msg.payload };
          case 'score_delta_explain':
            return { ...s, scoreDelta: msg.payload };
          case 'oracle_vote': {
            const isNewCycle = s.verdict !== null;
            return {
              ...s,
              votes: isNewCycle ? [msg.payload] : [...s.votes.slice(-5), msg.payload],
              verdict: null,
            };
          }
          case 'oracle_verdict':
            return { ...s, verdict: msg.payload };
          case 'intervention':
            return { ...s, intervention: msg.payload };
          case 'dream_complete':
            return { ...s, dreamBriefing: msg.payload };
          case 'tick':
            return { ...s, lastTick: msg.payload.timestamp };
          default:
            return s;
        }
      });
    };

    ws.onclose = () => {
      if (wsRef.current !== ws) return;
      wsRef.current = null;
      if (!mountedRef.current) return;
      setState(s => ({ ...s, connected: false }));
      const delay = reconnectDelay.current;
      reconnectTimer.current = setTimeout(() => {
        reconnectTimer.current = null;
        connect();
      }, delay);
      reconnectDelay.current = Math.min(delay * 2, 30000);
    };

    ws.onerror = () => {
      if (wsRef.current === ws) ws.close();
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    connect();
    return () => {
      mountedRef.current = false;
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      }
    };
  }, [connect]);

  return state;
}
