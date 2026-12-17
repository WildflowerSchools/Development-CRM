// drizzle-kit push exits 0 even when a statement fails: it prints the Postgres
// error and stops, leaving the statements it already ran in place. So a push
// only counts as done when it exited 0, printed its success line, and printed
// no database error.
const success = /\[✓\] Changes applied|No changes detected/;
const failure = /^\s*(error|PostgresError|DatabaseError)\b|^\s*routine: '|ERR_PNPM|Error: /m;

export function pushSucceeded(exitOk, output) {
  return Boolean(exitOk) && success.test(output) && !failure.test(output);
}
