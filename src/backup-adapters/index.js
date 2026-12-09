// Registry of backup server adapters. An adapter teaches the proxy how one kind of backup
// CORS service takes a request and returns the target's response:
//   supports(server, request)  -> boolean: can this server carry the request?
//   buildRequest(server, init) -> Request to send to the backup
//   readResponse(response)     -> the target's response (Response or Promise<Response>)
// `server` is a normalized BACKUP_CORS_SERVERS entry (see src/config.js).
import template from "./template.js";

export const BACKUP_ADAPTERS = { template };

export function getBackupAdapter(name) {
    return Object.hasOwn(BACKUP_ADAPTERS, name) ? BACKUP_ADAPTERS[name] : null;
}
