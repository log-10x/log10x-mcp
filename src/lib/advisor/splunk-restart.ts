/** The user and group that own the files Splunk in `home` writes, as a shell word. */
export const splunkOwner = (home: string): string => `"$(stat -c %U:%G ${home}/var)"`;

/**
 * Restarts Splunk in `home` as the user it runs as: through its systemd unit where it has one, else with
 * `splunk restart`, which waits without end under systemd. systemctl never asks for a password here, so a host that keeps the
 * restart of the unit to root gets the line for root at once. `home` is a path, or a quoted shell variable.
 */
export const restartLines = (home: string): string =>
  [
    `unit=$(sed -n 's/^SPLUNK_SERVER_NAME *= *//p' ${home}/etc/splunk-launch.conf | tail -n 1)`,
    `if [ -z "$unit" ] || ! systemctl cat "$unit" > /dev/null 2>&1; then ${home}/bin/splunk restart`,
    'elif ! systemctl --no-ask-password restart "$unit"; then',
    '  echo "This host did not let $(id -un) restart the systemd unit $unit. Run this line as root, then go on: systemctl restart $unit"; false',
    'fi',
  ].join('\n');

/** What the restart lines restart. */
export const unitNote = (home: string, example: string): string =>
  `Where systemd runs Splunk, the lines restart the unit that SPLUNK_SERVER_NAME in ${home}/etc/splunk-launch.conf names, such as ${example}. On a host that keeps that restart to root, they print the one line to run as root.`;

const HOME_VAR = '"$SPLUNK_HOME"';

/**
 * Who runs the commands that write in the folder SPLUNK_HOME names and restart Splunk. No step
 * uses a Splunk command that asks for a login: in a pasted block it would read
 * the next line as the user name.
 */
export const SPLUNK_HOME_COMMENTS = [
  '# Run this as the user Splunk runs as.',
  `# ${unitNote('$SPLUNK_HOME', 'Splunkd')}`,
  '# Set SPLUNK_HOME first; the command stops when it is not set.',
];

/** Unpacks an app package from Splunkbase and restarts Splunk. */
export const unpackApp = (app: string): string =>
  `tar -xzf ${app}-<version>.tar.gz -C "\${SPLUNK_HOME:?}/etc/apps" && {\n${restartLines(HOME_VAR)}\n}`;

/** Removes an app and its settings in each user's folder, restarts Splunk, then deletes the app's log files. */
export const removeApp = (app: string): string =>
  `rm -rf "\${SPLUNK_HOME:?}/etc/apps/${app}" && find "$SPLUNK_HOME/etc/users" -type d -name ${app} -prune -exec rm -rf {} + && {\n${restartLines(HOME_VAR)}\n} && find "$SPLUNK_HOME/var/log/splunk" -name 'tenx_*.log*' -delete`;
