/**
 * Creates the single BASINWATCH account, or resets its password.
 *
 *   npm run create-user            create the account (refuses if one exists)
 *   npm run create-user -- --reset change the password of the existing account
 *
 * Prompts for the username and password (password input is hidden).
 * Resetting signs out every existing session.
 */
import { db } from '../server/db.ts';
import { hashPassword } from '../server/auth.ts';

const MIN_PASSWORD = 12;
const reset = process.argv.includes('--reset');

// ---- input: hidden typing on a terminal, plain lines when piped
let pipedLines: string[] | null = null;
async function readPipedLine(): Promise<string> {
  if (!pipedLines) {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    pipedLines = text.split(/\r?\n/);
  }
  return pipedLines.shift() ?? '';
}

function ask(question: string, hidden = false): Promise<string> {
  process.stdout.write(question);
  if (!process.stdin.isTTY) {
    return readPipedLine().then((l) => {
      process.stdout.write('\n');
      return l;
    });
  }
  return new Promise((resolve) => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let buf = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(buf);
          return;
        } else if (ch === '\u0003') {
          process.stdout.write('\n');
          process.exit(130);
        } else if (ch === '\u007f' || ch === '\b') {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            if (!hidden) process.stdout.write('\b \b');
          }
        } else if (ch >= ' ') {
          buf += ch;
          if (!hidden) process.stdout.write(ch);
        }
      }
    };
    stdin.on('data', onData);
  });
}

function fail(msg: string): never {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
}

// ---- main
const existing = db.prepare('SELECT id, username FROM users').all() as { id: number; username: string }[];

if (existing.length > 0 && !reset) {
  fail(
    `An account already exists ("${existing[0].username}"). BASINWATCH has a single account.\n` +
      '  To change its password: npm run create-user -- --reset',
  );
}
if (existing.length === 0 && reset) fail('No account exists yet. Run: npm run create-user');

let username: string;
if (reset) {
  username = existing[0].username;
  console.log(`Resetting the password for "${username}".`);
} else {
  username = (await ask('Username: ')).trim();
  if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) {
    fail('Username must be 3 to 64 characters: letters, digits, dot, dash or underscore.');
  }
}

const password = await ask(`Password (min ${MIN_PASSWORD} characters): `, true);
if (password.length < MIN_PASSWORD) fail(`Password must be at least ${MIN_PASSWORD} characters.`);
if (password.length > 256) fail('Password must be at most 256 characters.');
const confirm = await ask('Repeat password: ', true);
if (password !== confirm) fail('Passwords do not match.');

const passwordHash = await hashPassword(password);

if (reset) {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, existing[0].id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing[0].id);
  console.log('✔ Password changed. All existing sessions were signed out.');
} else {
  db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run(
    username,
    passwordHash,
    Date.now(),
  );
  console.log(`✔ Account "${username}" created.`);
}
db.close();
