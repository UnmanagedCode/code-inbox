import { isLiveRow } from './cc.js';
import { CodedError } from './errors.js';
import { createServer } from './http.js';

// The REST surface for the plugin's page (docs/protocol.md → REST routes). Every handler calls the engine or the
// notifier and only maps the result or refusal onto HTTP; nothing here validates a message of its own.
export const STATUS = {
  BAD_REQUEST: 400,
  NAME_INVALID: 400,
  SHARE_INVALID: 400,
  NETWORK_INVALID: 400,
  CARD_INVALID: 400,
  FILE_NAME_INVALID: 400,
  FILE_PATH_INVALID: 400,
  NAME_MISSING: 409,
  NAME_TAKEN: 409,
  NAME_CONFLICT: 409,
  NOT_OWNER: 403,
  INBOX_UNKNOWN: 404,
  INVITE_UNKNOWN: 404,
  REQUEST_UNKNOWN: 404,
  IDENTITY_UNKNOWN: 404,
  MESSAGE_UNKNOWN: 404,
  FILE_NOT_HELD: 404,
  FILE_NONE: 409,
  OPERATOR_INVALID: 400,
  OPERATOR_UNKNOWN: 404,
  OPERATOR_NAME_TAKEN: 409,
  OPERATOR_IN_USE: 409,
  NOT_MEMBER: 409,
  TRANSPORT_UNCONFIGURED: 409,
  LISTEN_FAILED: 409,
  SHARE_UNSAFE: 409,
  ALREADY_MEMBER: 409,
  INVITE_EXISTS: 409,
  INVITE_ANSWERED: 409,
  REQUEST_EXISTS: 409,
  REQUEST_ANSWERED: 409,
  OWNER_CANNOT_LEAVE: 409,
  BODY_TOO_LARGE: 413,
  RECORD_TOO_LARGE: 413,
  PAYLOAD_TOO_LARGE: 413,
  FILE_TOO_LARGE: 413,
  UPLOAD_STALLED: 408,
  CONDUCTOR_UNAVAILABLE: 503,
  CONDUCTOR_RESTORING: 409,
  SPAWN_REFUSED: 502,
  TITLE_REFUSED: 502,
  PROMPT_REFUSED: 502,
};

export const statusFor = (err) => (err instanceof CodedError ? STATUS[err.code] ?? 409 : 500);

const field = (body, k) => (body && typeof body === 'object' ? body[k] : undefined);

export function buildRoutes({ engine, notifier, cc, mcp }) {
  const id = '([^/]+)';
  const post = (path, handler) => ({ method: 'POST', path, mutating: true, handler });
  return [
    { method: 'GET', path: /^\/api\/health$/, handler: () => ({ ok: true }) },
    { method: 'GET', path: /^\/api\/state$/, handler: () => ({ ...engine.state(), notify: notifier.view() }) },
    {
      method: 'GET', path: new RegExp(`^/api/inboxes/${id}/messages$`),
      handler: ({ params }) => ({ inbox: params[0], messages: engine.messages(params[0]) }),
    },
    {
      method: 'GET', path: /^\/api\/sessions$/,
      handler: async () => {
        const rows = await cc.instances();
        const sessions = notifier.view().operators.filter((o) => o.sessionId).map((o) => {
          const row = rows.find((r) => r.sessionId === o.sessionId);
          return { operatorId: o.id, sessionId: o.sessionId, status: row?.status ?? null, displayStatus: row?.displayStatus ?? null, live: row ? isLiveRow(row) : false };
        });
        return { sessions };
      },
    },
    post(/^\/api\/identity$/, ({ body }) => engine.setName(field(body, 'name'))),
    post(/^\/api\/share$/, ({ body }) => engine.setShare(field(body, 'dir'))),
    post(/^\/api\/network$/, ({ body }) => engine.setNetwork({ listen: field(body, 'listen'), connections: field(body, 'connections') })),
    post(/^\/api\/contacts$/, ({ body }) => engine.importCard(field(body, 'card'))),
    post(/^\/api\/announce$/, () => engine.announce()),
    post(/^\/api\/invites$/, ({ body }) => engine.invite(field(body, 'to'))),
    post(new RegExp(`^/api/invites/${id}/respond$`), ({ params, body }) => engine.respondInvite(params[0], field(body, 'accept'))),
    post(/^\/api\/inboxes$/, ({ body }) => engine.createSharedInbox(field(body, 'name'))),
    post(new RegExp(`^/api/inboxes/${id}/invites$`), ({ params, body }) => engine.inviteMember(params[0], field(body, 'to'))),
    post(new RegExp(`^/api/inboxes/${id}/join$`), ({ params }) => engine.requestJoin(params[0])),
    post(new RegExp(`^/api/join-requests/${id}/respond$`), ({ params, body }) => engine.respondJoin(params[0], field(body, 'accept'))),
    post(new RegExp(`^/api/inboxes/${id}/members/${id}/remove$`), ({ params }) => engine.removeMember(params[0], params[1])),
    post(new RegExp(`^/api/inboxes/${id}/delete$`), ({ params }) => engine.deleteInbox(params[0])),
    post(new RegExp(`^/api/inboxes/${id}/leave$`), ({ params }) => engine.leaveInbox(params[0])),
    post(new RegExp(`^/api/inboxes/${id}/messages$`), ({ params, body }) => engine.sendMessage(params[0], field(body, 'body'))),
    // A file upload: the raw bytes, the name in the query (percent-encoded). Answers {id, inbox, file}.
    {
      method: 'POST', path: new RegExp(`^/api/inboxes/${id}/files$`), mutating: true, raw: { maxBytes: engine.fileMaxBytes },
      handler: ({ params, query, stream }) => engine.sendFile(params[0], { source: stream, name: query.get('name') ?? '' }),
    },
    {
      method: 'GET', path: new RegExp(`^/api/inboxes/${id}/messages/${id}/file$`),
      handler: ({ params }) => ({ download: engine.fileFor(params[0], params[1]) }),
    },
    post(/^\/api\/operators$/, ({ body }) => notifier.createOperator(body)),
    post(new RegExp(`^/api/operators/${id}/update$`), ({ params, body }) => notifier.updateOperator(params[0], body)),
    post(new RegExp(`^/api/operators/${id}/activate$`), ({ params }) => notifier.activate(params[0])),
    post(new RegExp(`^/api/operators/${id}/delete$`), ({ params }) => notifier.deleteOperator(params[0])),
    post(new RegExp(`^/api/inboxes/${id}/operator$`), ({ params, body }) => notifier.assignInbox(params[0], field(body, 'operatorId'))),
    post(/^\/api\/default-operator$/, ({ body }) => notifier.setDefaultOperator(field(body, 'operatorId'))),
    post(new RegExp(`^/api/inboxes/${id}/messages/${id}/file/fetch$`), async ({ params }) => {
      const { state, have, error } = await engine.fetchFile(params[0], params[1]);
      return { state, have, error };
    }),
    post(new RegExp(`^/api/inboxes/${id}/messages/${id}/file/delete$`), ({ params }) => ({ state: engine.removeFile(params[0], params[1]).state })),
    post(/^\/api\/mcp$/, ({ body }) => mcp.handle(body)),
  ];
}

// `uploadStallMs` overrides UPLOAD_STALL_MS (tests).
export function createApp({ engine, notifier, cc, mcp, distDir, uploadStallMs, log }) {
  return createServer({ routes: buildRoutes({ engine, notifier, cc, mcp }), distDir, statusFor, ...(uploadStallMs ? { uploadStallMs } : {}), log });
}
