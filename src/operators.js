import { randomUUID } from 'node:crypto';
import { CodedError } from './errors.js';

// Operators and how inboxes route to them (docs/features.md → Operators). The routing lives in settings.json under
// `routing`; this module owns its content and nothing else: pure functions over a routing value, no I/O, no timers.
// An edit takes the current routing and returns {routing, result}, or throws a CodedError and changes nothing.

// The name becomes the spawned conductor's title: cc caps a title at MAX_TITLE_LEN (src/sessionTitleText.ts there).
export const OPERATOR_NAME_MAX = 100;
// A start prompt goes out inside one send_prompt, far below cc's request cap.
export const START_PROMPT_MAX = 16_000;

export const EMPTY_ROUTING = Object.freeze({ operators: Object.freeze([]), assignments: Object.freeze({}), defaultOperator: null });

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

// The operator an inbox routes to: its own assignment, else the default, else null (None: not notified).
export const routeOf = (routing, inbox) => routing.assignments[inbox] ?? routing.defaultOperator ?? null;

const find = (routing, id) => routing.operators.find((o) => o.id === id);

function need(routing, id) {
  if (typeof id !== 'string') throw new CodedError('BAD_REQUEST', 'operator id must be a string');
  const op = find(routing, id);
  if (!op) throw new CodedError('OPERATOR_UNKNOWN', 'no operator with that id');
  return op;
}

function checkName(routing, name, exceptId) {
  if (typeof name !== 'string') throw new CodedError('BAD_REQUEST', 'name must be a string');
  const trimmed = name.trim();
  if (!trimmed) throw new CodedError('OPERATOR_INVALID', 'name must not be empty');
  if (trimmed.length > OPERATOR_NAME_MAX) throw new CodedError('OPERATOR_INVALID', `name must be at most ${OPERATOR_NAME_MAX} characters`);
  if (CONTROL_RE.test(trimmed)) throw new CodedError('OPERATOR_INVALID', 'name must not contain control characters');
  if (routing.operators.some((o) => o.id !== exceptId && o.name === trimmed)) throw new CodedError('OPERATOR_NAME_TAKEN', 'another operator already has that name');
  return trimmed;
}

function checkPrompt(startPrompt) {
  if (typeof startPrompt !== 'string') throw new CodedError('BAD_REQUEST', 'startPrompt must be a string');
  if (startPrompt.length > START_PROMPT_MAX) throw new CodedError('OPERATOR_INVALID', `startPrompt must be at most ${START_PROMPT_MAX} characters`);
  return startPrompt;
}

// An edit's input is a JSON object; only an absent `startPrompt` on create means ''.
function checkInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CodedError('BAD_REQUEST', 'the request body must be an object');
}

export function createOperator(routing, input) {
  checkInput(input);
  const name = checkName(routing, input.name);
  const startPrompt = input.startPrompt === undefined ? '' : checkPrompt(input.startPrompt);
  const operator = { id: randomUUID(), name, startPrompt };
  return { routing: { ...routing, operators: [...routing.operators, operator] }, result: { operator } };
}

export function updateOperator(routing, id, input) {
  const current = need(routing, id);
  checkInput(input);
  const operator = {
    ...current,
    ...(input.name === undefined ? {} : { name: checkName(routing, input.name, id) }),
    ...(input.startPrompt === undefined ? {} : { startPrompt: checkPrompt(input.startPrompt) }),
  };
  return { routing: { ...routing, operators: routing.operators.map((o) => (o.id === id ? operator : o)) }, result: { operator } };
}

// `inboxIds`: the inboxes this install belongs to now. Only those can block a delete; assignments of inboxes it has
// left are dropped with the operator.
export function deleteOperator(routing, id, inboxIds) {
  need(routing, id);
  const current = new Set(inboxIds);
  const inboxes = Object.entries(routing.assignments).filter(([inbox, op]) => op === id && current.has(inbox)).length;
  const isDefault = routing.defaultOperator === id;
  if (inboxes > 0 || isDefault) {
    const uses = [isDefault ? 'the default' : null, inboxes > 0 ? `${inboxes} inbox${inboxes === 1 ? '' : 'es'}` : null].filter(Boolean).join(' and ');
    throw new CodedError('OPERATOR_IN_USE', `operator is in use by ${uses}`);
  }
  const assignments = Object.fromEntries(Object.entries(routing.assignments).filter(([, op]) => op !== id));
  return { routing: { ...routing, operators: routing.operators.filter((o) => o.id !== id), assignments }, result: { id } };
}

// `operatorId` null clears the assignment: the inbox follows the default again.
export function assignInbox(routing, inbox, operatorId, inboxIds) {
  if (typeof inbox !== 'string') throw new CodedError('BAD_REQUEST', 'inbox must be a string');
  if (operatorId !== null && typeof operatorId !== 'string') throw new CodedError('BAD_REQUEST', 'operatorId must be an operator id or null');
  if (!inboxIds.includes(inbox)) throw new CodedError('INBOX_UNKNOWN', 'this install is not a party or member of that inbox');
  if (operatorId !== null) need(routing, operatorId);
  const { [inbox]: _dropped, ...rest } = routing.assignments;
  const assignments = operatorId === null ? rest : { ...rest, [inbox]: operatorId };
  return { routing: { ...routing, assignments }, result: { inbox, operatorId } };
}

export function setDefaultOperator(routing, operatorId) {
  if (operatorId !== null && typeof operatorId !== 'string') throw new CodedError('BAD_REQUEST', 'operatorId must be an operator id or null');
  if (operatorId !== null) need(routing, operatorId);
  return { routing: { ...routing, defaultOperator: operatorId }, result: { defaultOperator: operatorId } };
}
