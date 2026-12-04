import { readCaptures } from './capture.ts';
import { loadPool } from './candidates.ts';
import { readHistory } from './replay-history.ts';
import { replay } from './replay.ts';

const [directory, poolFile, historyDirectory, ...extra] = process.argv.slice(2);
if (!directory || !poolFile || extra.length) throw new Error('Usage: replay-cli.ts CAPTURES POOL.json [HISTORY_DIRECTORY]');
const { captures, problems } = readCaptures(directory);
const pool = loadPool(poolFile);
if (problems.length || pool.problems.length) throw new Error([...problems, ...pool.problems].join('\n'));
console.log(JSON.stringify(replay(captures, pool, historyDirectory ? readHistory(historyDirectory) : []), null, 2));
