import { randomBytes } from 'node:crypto';
import { GetCommand, PutCommand, UpdateCommand, DeleteCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { SESv2Client, CreateEmailIdentityCommand } from '@aws-sdk/client-sesv2';
import { ddb, TABLE } from './db.mjs';
import { boxFor, isValidTz } from './schedule.mjs';

const MAX_FRIENDS = 5;
const MAX_TIMES = 20;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class Bad extends Error {}

// While SES is in the sandbox it only delivers to verified addresses, so ask SES to send a
// verification email to each new address. Turn off with AUTO_VERIFY=false once production access is granted.
const ses = new SESv2Client({});
async function requestVerification(addresses) {
  if (process.env.AUTO_VERIFY === 'false') return;
  await Promise.all(addresses.map(async (a) => {
    try {
      await ses.send(new CreateEmailIdentityCommand({ EmailIdentity: a }));
      console.log(JSON.stringify({ verificationRequested: a.replace(/^(.).*@/, '$1***@') }));
    } catch (e) {
      if (e.name !== 'AlreadyExistsException') console.error('verify request failed', e.name);
    }
  }));
}
const reply = (status, body) => ({
  statusCode: status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
});

function profileFrom(body) {
  const name = String(body.name ?? '').trim().slice(0, 60);
  const email = String(body.email ?? '').trim().toLowerCase();
  const tz = String(body.tz ?? '');
  const friends = (Array.isArray(body.friends) ? body.friends : [])
    .map((f) => String(f).trim().toLowerCase()).filter(Boolean);
  if (!name) throw new Bad('Name is required.');
  if (!EMAIL_RE.test(email)) throw new Bad('Your email address looks wrong.');
  if (!isValidTz(tz)) throw new Bad('Unknown time zone.');
  if (friends.length === 0) throw new Bad('Add at least one friend.');
  if (friends.length > MAX_FRIENDS) throw new Bad(`At most ${MAX_FRIENDS} friends.`);
  for (const f of friends) if (!EMAIL_RE.test(f)) throw new Bad(`Friend email looks wrong: ${f}`);
  return { name, email, tz, friends: [...new Set(friends)] };
}

async function load(token) {
  const r = await ddb.send(new GetCommand({ TableName: TABLE, Key: { id: token } }));
  if (!r.Item) throw Object.assign(new Error('not found'), { status: 404 });
  return r.Item;
}

function view(p, now = Date.now()) {
  const times = Object.entries(p.times ?? {}).map(([tid, t]) => {
    const box = boxFor(t, p.tz, now);
    return {
      id: tid, time: t.time, repeat: t.repeat, date: t.date,
      box: box && { key: box.key, dueMs: box.ms, checked: t.doneFor === box.key, late: box.late && t.remindedFor === box.key },
    };
  }).sort((a, b) => (a.box?.dueMs ?? Infinity) - (b.box?.dueMs ?? Infinity));
  return { name: p.name, email: p.email, tz: p.tz, friends: p.friends, times };
}

export async function handler(event) {
  try {
    const route = event.routeKey;
    const token = event.pathParameters?.token;
    const tid = event.pathParameters?.tid;
    const body = event.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body) : {};
    const now = Date.now();

    if (route === 'POST /signup') {
      const prof = profileFrom(body);
      const id = randomBytes(18).toString('base64url');
      const item = { id, ...prof, times: {}, createdAt: now };
      await ddb.send(new PutCommand({ TableName: TABLE, Item: item, ConditionExpression: 'attribute_not_exists(id)' }));
      await requestVerification([prof.email, ...prof.friends]);
      return reply(200, { token: id, ...view(item, now) });
    }

    // Main page list: names and links only (temporary until there is a login).
    if (route === 'GET /people') {
      const people = [];
      let startKey;
      do {
        const page = await ddb.send(new ScanCommand({
          TableName: TABLE, ExclusiveStartKey: startKey,
          ProjectionExpression: 'id, #n', ExpressionAttributeNames: { '#n': 'name' },
        }));
        startKey = page.LastEvaluatedKey;
        for (const p of page.Items ?? []) people.push({ name: p.name, token: p.id });
      } while (startKey);
      people.sort((a, b) => a.name.localeCompare(b.name));
      return reply(200, { people });
    }

    if (!token || token.length < 20) return reply(404, { error: 'Not found' });

    if (route === 'GET /u/{token}') {
      return reply(200, view(await load(token), now));
    }

    if (route === 'PUT /u/{token}') {
      const prof = profileFrom(body);
      const r = await ddb.send(new UpdateCommand({
        TableName: TABLE, Key: { id: token },
        UpdateExpression: 'SET #n = :n, email = :e, tz = :tz, friends = :f',
        ConditionExpression: 'attribute_exists(id)',
        ExpressionAttributeNames: { '#n': 'name' },
        ExpressionAttributeValues: { ':n': prof.name, ':e': prof.email, ':tz': prof.tz, ':f': prof.friends },
        ReturnValues: 'ALL_NEW',
      }));
      await requestVerification([prof.email, ...prof.friends]);
      return reply(200, view(r.Attributes, now));
    }

    if (route === 'DELETE /u/{token}') {
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { id: token } }));
      return reply(200, { deleted: true });
    }

    if (route === 'POST /u/{token}/times') {
      const p = await load(token);
      if (Object.keys(p.times ?? {}).length >= MAX_TIMES) throw new Bad(`At most ${MAX_TIMES} check-in times.`);
      const time = String(body.time ?? '');
      const repeat = body.repeat === 'once' ? 'once' : 'daily';
      if (!TIME_RE.test(time)) throw new Bad('Pick a time.');
      const t = { time, repeat, createdAt: now };
      if (repeat === 'once') {
        if (!DATE_RE.test(String(body.date ?? ''))) throw new Bad('Pick a date.');
        t.date = body.date;
        if (!boxFor(t, p.tz, now)) throw new Bad('That date and time has already passed.');
      }
      const newId = randomBytes(6).toString('base64url');
      const r = await ddb.send(new UpdateCommand({
        TableName: TABLE, Key: { id: token },
        UpdateExpression: 'SET times.#t = :t',
        ExpressionAttributeNames: { '#t': newId },
        ExpressionAttributeValues: { ':t': t },
        ReturnValues: 'ALL_NEW',
      }));
      return reply(200, view(r.Attributes, now));
    }

    if (route === 'DELETE /u/{token}/times/{tid}') {
      const r = await ddb.send(new UpdateCommand({
        TableName: TABLE, Key: { id: token },
        UpdateExpression: 'REMOVE times.#t',
        ConditionExpression: 'attribute_exists(id)',
        ExpressionAttributeNames: { '#t': tid },
        ReturnValues: 'ALL_NEW',
      }));
      return reply(200, view(r.Attributes, now));
    }

    if (route === 'POST /u/{token}/times/{tid}/check') {
      const p = await load(token);
      const t = p.times?.[tid];
      if (!t) return reply(404, { error: 'Not found' });
      const box = boxFor(t, p.tz, now);
      if (!box) throw new Bad('Nothing left to check in for.');
      const r = await ddb.send(new UpdateCommand({
        TableName: TABLE, Key: { id: token },
        UpdateExpression: 'SET times.#t.doneFor = :k',
        ConditionExpression: 'attribute_exists(times.#t)',
        ExpressionAttributeNames: { '#t': tid },
        ExpressionAttributeValues: { ':k': box.key },
        ReturnValues: 'ALL_NEW',
      }));
      return reply(200, view(r.Attributes, now));
    }

    return reply(404, { error: 'Not found' });
  } catch (err) {
    if (err instanceof Bad) return reply(400, { error: err.message });
    if (err.status === 404 || err.name === 'ConditionalCheckFailedException') return reply(404, { error: 'Not found' });
    if (err instanceof SyntaxError) return reply(400, { error: 'Bad request' });
    console.error(err);
    return reply(500, { error: 'Something went wrong' });
  }
}
