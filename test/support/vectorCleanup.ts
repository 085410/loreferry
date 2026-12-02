import { execFile } from 'node:child_process';

type IsolatedTestContext = { mongoUrl: string; parserUrl: string; databaseName: string };

/**
 * Registry rows deliberately outlive document deletion in the application so their
 * vector dimension constraint remains stable. Only tests may remove their own
 * now-empty rows, after stopping their engine and deleting all fixture documents.
 * This helper never changes the parser's production deletion behavior.
 */
export async function cleanupTestVectorSpaces(ownerIds: readonly string[], context: IsolatedTestContext): Promise<number> {
  const owners = [...new Set(ownerIds)];
  if (!owners.length) return 0;
  let mongo: URL;
  let parser: URL;
  try { mongo = new URL(context.mongoUrl); parser = new URL(context.parserUrl); }
  catch { throw new Error('Test vector cleanup requires the independent local LoreFerry infrastructure.'); }
  if ((process.env.LOREFERRY_INTEGRATION_TESTS !== 'true' && process.env.LOREFERRY_BROWSER_TESTS !== 'true') ||
      !/^loreferry_test_[a-z0-9_]+$/.test(context.databaseName) || context.databaseName !== process.env.MONGO_DATABASE ||
      mongo.protocol !== 'mongodb:' || mongo.hostname !== '127.0.0.1' || mongo.port !== '27029' ||
      parser.protocol !== 'http:' || parser.hostname !== '127.0.0.1' || parser.port !== '8012' ||
      parser.username || parser.password || parser.search || parser.hash || !['', '/'].includes(parser.pathname) || owners.length > 10) {
    throw new Error('Refusing vector cleanup outside an isolated LoreFerry test namespace.');
  }
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
  const testOwner = /^test-[ab]-([a-f0-9]{32})$/;
  for (const owner of owners) {
    const match = testOwner.exec(owner);
    if (!uuid.test(owner) && !(match && context.databaseName.endsWith(match[1]))) {
      throw new Error('Vector cleanup accepts only exact generated test owner identifiers.');
    }
  }
  // psql's :'name' expansion quotes values as SQL literals; no shell is involved.
  const parameters = owners.map((_, index) => `:'owner${index}'`).join(', ');
  const script = `BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '8s';
SELECT count(*) FROM (
  SELECT owner_id, fingerprint FROM loreferry_vector_spaces
  WHERE owner_id IN (${parameters}) FOR UPDATE
) AS locked_test_spaces;
WITH removed AS (
  DELETE FROM loreferry_vector_spaces AS spaces
  WHERE spaces.owner_id IN (${parameters})
    AND NOT EXISTS (
      SELECT 1 FROM loreferry_chunks AS chunks
      WHERE chunks.owner_id = spaces.owner_id AND chunks.fingerprint = spaces.fingerprint
    )
  RETURNING 1
)
SELECT count(*) FROM removed;
COMMIT;
`;
  const args = ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'loreferry', '-d', 'loreferry', '-v', 'ON_ERROR_STOP=1', '-X', '-qAt'];
  owners.forEach((owner, index) => args.push('-v', `owner${index}=${owner}`));
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile('docker', args, { timeout: 15_000, maxBuffer: 64 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(new Error('Isolated test vector registry cleanup failed; no broader cleanup was attempted.'));
      else resolve(stdout);
    });
    child.stdin?.on('error', () => { /* execFile reports process failures through its callback. */ });
    child.stdin?.end(script);
  });
  const counts = output.trim().split(/\r?\n/).filter(line => /^\d+$/.test(line));
  const deleted = Number(counts.at(-1));
  if (counts.length !== 2 || !Number.isSafeInteger(deleted)) throw new Error('Unexpected isolated test registry cleanup result.');
  return deleted;
}
