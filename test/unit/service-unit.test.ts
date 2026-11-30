// The service manager job that runs a daemon: which unit or launchd job doctor
// names for a lock that records no client starter (issue #505). Each case hands
// its own answers, so no case asks a real service manager.
import assert from 'node:assert/strict';
import test from 'node:test';
import { serviceJobOf, type CommandRunner } from '../../src/daemon/service-unit.ts';

/** A runner that answers the commands a case names and records each call, in order. */
function scripted(answers: Record<string, string | undefined>): { exec: CommandRunner; calls: string[] } {
  const calls: string[] = [];
  const exec: CommandRunner = async (file, args) => {
    const call = `${file} ${args.join(' ')}`;
    calls.push(call);
    return answers[call];
  };
  return { exec, calls };
}

const SYSTEMD_LIST = 'systemctl --user list-units --type=service --all --no-legend --plain --full --no-pager';
/** The one `show` call, over the units the listing named. */
const systemdShow = (...units: string[]): string => `systemctl --user show ${units.join(' ')} -p Id -p MainPID`;
/** What `list-units` prints for a unit, in its five columns. */
const listed = (unit: string): string => `${unit.padEnd(34)} loaded    active   running The Bellwether daemon`;

test('a systemd user service whose main process is the pid is the job that runs the daemon', async () => {
  const { exec, calls } = scripted({
    [SYSTEMD_LIST]: `${listed('bellwether-daemon.service')}\n${listed('ssh-agent.service')}\n`,
    [systemdShow('bellwether-daemon.service', 'ssh-agent.service')]: 'Id=bellwether-daemon.service\nMainPID=4242\n\nId=ssh-agent.service\nMainPID=1967\n',
  });
  assert.deepEqual(await serviceJobOf(4242, { platform: 'linux', exec }), { manager: 'systemd', name: 'bellwether-daemon.service' });
  assert.deepEqual(calls, [SYSTEMD_LIST, systemdShow('bellwether-daemon.service', 'ssh-agent.service')]);
});

test('a unit whose main process is another pid is not the daemon\'s', async () => {
  const { exec } = scripted({
    [SYSTEMD_LIST]: `${listed('bellwether-daemon.service')}\n${listed('ssh-agent.service')}\n`,
    [systemdShow('bellwether-daemon.service', 'ssh-agent.service')]: 'Id=bellwether-daemon.service\nMainPID=1111\n\nId=ssh-agent.service\nMainPID=1967\n',
  });
  assert.equal(await serviceJobOf(4242, { platform: 'linux', exec }), undefined);
});

test('a unit the operator named for themselves still counts, because the pid is the proof', async () => {
  const { exec } = scripted({ [SYSTEMD_LIST]: `${listed('fleet.service')}\n`, [systemdShow('fleet.service')]: 'Id=fleet.service\nMainPID=4242\n' });
  assert.deepEqual(await serviceJobOf(4242, { platform: 'linux', exec }), { manager: 'systemd', name: 'fleet.service' });
});

test('a scope or a mount is not a service, and its name never stands for the daemon', async () => {
  const { exec, calls } = scripted({ [SYSTEMD_LIST]: `${listed('session-3.scope')}\n${listed('mnt-bellwether.mount')}\n` });
  assert.equal(await serviceJobOf(4242, { platform: 'linux', exec }), undefined);
  // Asking `show` about a unit that is not a service would be a call with no question in it.
  assert.equal(calls[0], SYSTEMD_LIST);
  assert.doesNotMatch(calls.join('\n'), / show /);
});

test('a launchd job whose program is the Bellwether daemon is named with its domain', async () => {
  const { exec, calls } = scripted({
    'launchctl list': 'PID\tStatus\tLabel\n-\t0\tcom.apple.something\n4242\t0\texample.bellwether.daemon\n',
    'launchctl print gui/501/example.bellwether.daemon': 'gui/501/example.bellwether.daemon = {\n\tpath = /Users/x/Library/LaunchAgents/example.bellwether.daemon.plist\n\tprogram = /opt/homebrew/bin/bellwether\n\targuments = {\n\t\t/opt/homebrew/bin/bellwether\n\t\tdaemon\n\t}\n}\n',
  });
  assert.deepEqual(await serviceJobOf(4242, { platform: 'darwin', exec, uid: 501 }), { manager: 'launchd', name: 'gui/501/example.bellwether.daemon' });
  assert.deepEqual(calls, ['launchctl list', 'launchctl print gui/501/example.bellwether.daemon']);
});

test('a launchd job whose program runs something else is not the Bellwether daemon', async () => {
  const { exec } = scripted({
    'launchctl list': '4242\t0\texample.worker\n',
    'launchctl print gui/501/example.worker': 'gui/501/example.worker = {\n\tprogram = /usr/bin/worker\n\targuments = {\n\t\t/usr/bin/worker\n\t}\n}\n',
  });
  assert.equal(await serviceJobOf(4242, { platform: 'darwin', exec, uid: 501 }), undefined);
});

test('a launchd job whose print cannot be read is not named from the pid alone', async () => {
  const { exec } = scripted({ 'launchctl list': '4242\t0\texample.bellwether.daemon\n', 'launchctl print gui/501/example.bellwether.daemon': undefined });
  assert.equal(await serviceJobOf(4242, { platform: 'darwin', exec, uid: 501 }), undefined);
});

test('a machine with no service manager that names the pid leaves the answer undefined', async () => {
  const { exec } = scripted({});
  assert.equal(await serviceJobOf(4242, { platform: 'linux', exec }), undefined);
  assert.deepEqual(await serviceJobOf(4242, { platform: 'darwin', exec, uid: 501 }), undefined);
});

test('the machine asks its own service manager first', async () => {
  const linux = scripted({ [SYSTEMD_LIST]: `${listed('bellwether-daemon.service')}\n`, [systemdShow('bellwether-daemon.service')]: 'Id=bellwether-daemon.service\nMainPID=4242\n' });
  await serviceJobOf(4242, { platform: 'linux', exec: linux.exec });
  assert.equal(linux.calls[0], SYSTEMD_LIST);
  const mac = scripted({ 'launchctl list': '' });
  await serviceJobOf(4242, { platform: 'darwin', exec: mac.exec, uid: 501 });
  assert.equal(mac.calls[0], 'launchctl list');
});

test('a pid the kernel owns, or one that is no process, is asked of nobody', async () => {
  for (const pid of [0, 1, -4, 4.5]) {
    const { exec, calls } = scripted({});
    assert.equal(await serviceJobOf(pid, { platform: 'linux', exec }), undefined, String(pid));
    assert.deepEqual(calls, [], String(pid));
  }
});
