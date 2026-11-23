import { HubConnection, HubConnectionBuilder, LogLevel } from '@microsoft/signalr';
import { API_BASE } from './base';
import { getToken } from './auth';
import { hubRetryPolicy, tuneHub } from '../net/connectionGuard';

export function createGameConnection(): HubConnection {
  const conn = new HubConnectionBuilder()
    .withUrl(`${API_BASE}/gamehub`, { accessTokenFactory: getToken })
    // Never gives up: while it retries, the "Connecting to server…" panel blocks play (net/connectionGuard).
    .withAutomaticReconnect(hubRetryPolicy)
    .configureLogging(LogLevel.Warning)
    .build();
  tuneHub(conn);
  return conn;
}
