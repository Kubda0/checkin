import { ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { ddb, TABLE } from './db.mjs';
import { action } from './schedule.mjs';

const ses = new SESv2Client({});
const FROM = process.env.FROM_ADDRESS;
const SITE = process.env.SITE_URL;

async function send(to, subject, text) {
  await ses.send(new SendEmailCommand({
    FromEmailAddress: `Check-in <${FROM}>`,
    Destination: { ToAddresses: to },
    Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: text } } } },
  }));
}

// Mark the step first (conditionally) so two overlapping runs can't both send.
async function claim(id, tid, field, key) {
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: { id },
      UpdateExpression: `SET times.#t.${field} = :k`,
      ConditionExpression: `attribute_exists(times.#t) AND (attribute_not_exists(times.#t.${field}) OR times.#t.${field} <> :k)` +
        ' AND (attribute_not_exists(times.#t.doneFor) OR times.#t.doneFor <> :k)',
      ExpressionAttributeNames: { '#t': tid },
      ExpressionAttributeValues: { ':k': key },
    }));
    return true;
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') return false;
    throw e;
  }
}

export async function handler() {
  const now = Date.now();
  let startKey;
  do {
    const page = await ddb.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey: startKey }));
    startKey = page.LastEvaluatedKey;
    for (const p of page.Items ?? []) {
      for (const [tid, t] of Object.entries(p.times ?? {})) {
        try {
          const a = action(t, p.tz, now);
          if (!a) continue;
          if (a.kind === 'remind' && await claim(p.id, tid, 'remindedFor', a.key)) {
            await send([p.email], 'You forgot to check in',
              `Hi ${p.name},\n\nYou haven't checked in yet. Check in within 15 minutes or your friends will be notified:\n\n${SITE}/#${p.id}\n`);
            console.log(JSON.stringify({ sent: 'remind', id: p.id.slice(0, 6), tid }));
          } else if (a.kind === 'alert' && await claim(p.id, tid, 'alertedFor', a.key)) {
            await send(p.friends, `${p.name} did not check in`,
              `${p.name} (${p.email}) did not check in at a scheduled time and did not respond to a reminder within 15 minutes.\n\nYou are getting this because ${p.name} listed you as a friend to contact.\n`);
            console.log(JSON.stringify({ sent: 'alert', id: p.id.slice(0, 6), tid }));
          }
        } catch (e) {
          console.error('failed', p.id.slice(0, 6), tid, e);
        }
      }
    }
  } while (startKey);
}
