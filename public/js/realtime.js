const HEARTBEAT_INTERVAL_MS = 20000;

export function createRealtimeClient({ onEvent, onStatusChange }) {
  let ws = null;
  let token = null;
  let intentionalClose = false;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let retryDelay = 1200;

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function wsUrl() {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }

  function send(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }

  function scheduleReconnect() {
    if (intentionalClose || !token) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 1.6, 15000);
    reconnectTimer = setTimeout(() => {
      connect(token);
    }, delay);
  }

  function connect(nextToken) {
    token = nextToken;
    intentionalClose = false;
    clearTimers();

    if (ws) {
      try {
        ws.onclose = null;
        ws.close();
      } catch {
        // ignore
      }
      ws = null;
    }

    onStatusChange('connecting');
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      onStatusChange('disconnected');
      scheduleReconnect();
      return;
    }

    ws.addEventListener('open', () => {
      send({ type: 'auth', token });
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'auth:ok') {
        retryDelay = 1200;
        onStatusChange('connected');
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(() => {
          send({ type: 'ping' });
        }, HEARTBEAT_INTERVAL_MS);
      } else if (msg.type === 'auth:error') {
        intentionalClose = true;
        onStatusChange('disconnected');
      }
      onEvent(msg);
    });

    ws.addEventListener('close', () => {
      clearTimers();
      onStatusChange('disconnected');
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // close event handles reconnect
    });
  }

  function disconnect() {
    intentionalClose = true;
    token = null;
    clearTimers();
    if (ws) {
      try {
        ws.close(1000, 'Client lock or logout');
      } catch {
        // ignore
      }
      ws = null;
    }
    onStatusChange('disconnected');
  }

  return {
    connect,
    disconnect,
    send,
    isOpen: () => Boolean(ws && ws.readyState === WebSocket.OPEN)
  };
}
