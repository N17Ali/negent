const target = process.argv[2];
if (target !== '--local' && target !== '--remote') {
  throw new Error('Specify --local or --remote');
}

function execute(args, capture = false) {
  const result = Bun.spawnSync(['bun', 'run', 'wrangler', 'd1', 'execute', 'negent-db', target, ...args], {
    stdout: capture ? 'pipe' : 'inherit',
    stderr: 'inherit',
  });
  if (result.exitCode !== 0) {
    if (capture) console.error(result.stdout.toString());
    process.exit(result.exitCode || 1);
  }
  return capture ? JSON.parse(result.stdout.toString()) : undefined;
}

const tables = execute([
  '--json', '--command',
  "SELECT 'articles' AS table_name, name FROM pragma_table_info('article_translations') UNION ALL "
    + "SELECT 'requests', name FROM pragma_table_info('translation_requests')",
], true)[0].results;
const articles = new Set(tables.filter((row) => row.table_name === 'articles').map((row) => row.name));
const requests = new Set(tables.filter((row) => row.table_name === 'requests').map((row) => row.name));

if (requests.size && !requests.has('message_id')) {
  execute(['--file=migration_006_translation_reply.sql', '--yes']);
}
if (articles.size && !articles.has('public_id') && !articles.has('completed_at')) {
  execute(['--file=migration_007_hosted_translations.sql', '--yes']);
} else if (articles.has('public_id') !== articles.has('completed_at')) {
  throw new Error('Hosted-translation migration is partially applied. Both columns are required.');
}
execute(['--file=schema.sql', '--yes']);
execute(['--file=migration_009_rich_translation_requests.sql', '--yes']);
