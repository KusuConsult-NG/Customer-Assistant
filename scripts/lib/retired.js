/**
 * Stops a one-off script that has done its work and would now undo corrected
 * facts. The file is kept as a record; running it only says what to do instead.
 */
function retired(script, why) {
  console.error(
    `\n✗ ${script} is retired and has changed nothing.\n\n` +
      `  ${why}\n\n` +
      `  To correct what citizens are told, change its record in data/, with a source:\n` +
      `      data/verified-leadership.json   who leads an office\n` +
      `      data/official-contacts.json     phone numbers\n` +
      `  then:\n` +
      `      npm run leadership:apply -- --apply\n` +
      `      npm run facts:check\n`
  );
  process.exit(1);
}

module.exports = { retired };
