import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const python = process.platform === 'win32' ? 'python' : 'python3';
const source = fileURLToPath(new URL('../src/features/pixiv/ssh_gateway.py', import.meta.url));
const available = spawnSync(python, ['--version'], { timeout: 5000 }).status === 0;
const load = 'import importlib.util,sys; s=importlib.util.spec_from_file_location("gateway",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)\n';

test('PID网关仅通过已有密钥转发固定东京端口，保留主机验证', { skip: !available }, () => {
  const result = spawnSync(python, ['-B', '-c', load + `
command=m.ssh_command('ubuntu@example.com','/private/key','/private/known')
assert command[-3:]==['-W','127.0.0.1:3222','ubuntu@example.com']
assert 'StrictHostKeyChecking=yes' in command and 'BatchMode=yes' in command
assert 'UserKnownHostsFile='+str(m.Path('/private/known')) in command and 'IdentitiesOnly=yes' in command
for host in ['-oProxyCommand=evil','ubuntu@host;evil','ubuntu@host/path','user name@host']:
 try:m.ssh_command(host,'key','known')
 except ValueError:pass
 else:raise AssertionError(host)
`, source], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
});

test('PID网关每个请求建立新进程，完整转发响应且退出释放资源', { skip: !available || process.platform === 'win32' }, async (t) => {
  const script = load + `
server=m.Server(('127.0.0.1',0),m.Handler)
server.command=[sys.executable,'-u','-c',"import os;os.read(0,4096);body=str(os.getpid()).encode();sep=bytes([13,10]);os.write(1,b'HTTP/1.1 200 OK'+sep+b'Connection: close'+sep+b'Content-Length: '+str(len(body)).encode()+sep+sep+body)"]
print(server.server_address[1],flush=True);server.serve_forever()
`;
  const child = spawn(python, ['-B', '-u', '-c', script, source], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { const stopped = once(child, 'exit'); child.kill(); await stopped; });
  const [chunk] = await once(child.stdout, 'data');
  const port = Number(chunk.toString().trim());
  const request = () => new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.setTimeout(5000, () => socket.destroy(new Error('Gateway timeout')));
    socket.once('error', reject);
    socket.once('connect', () => socket.write('GET /healthz HTTP/1.1\r\nHost: local\r\n\r\n'));
    let response = '';
    socket.on('data', (data) => { response += data; });
    socket.once('end', () => resolve(response));
  });
  const first = await request(), second = await request();
  assert.match(first, /^HTTP\/1.1 200 OK/);
  assert.match(second, /^HTTP\/1.1 200 OK/);
  assert.notEqual(first.split('\r\n\r\n')[1], second.split('\r\n\r\n')[1]);
});

test('SSH连接池默认按新阈值复用，超龄空闲及时关闭，忙碌连接不共享且异常连接即时淘汰', { skip: !available }, () => {
  const script = load + `
assert m.DEFAULT_BATCH_SIZE == 30 and m.DEFAULT_MAX_AGE == 180 and m.DEFAULT_IDLE_SECONDS == 30
now=[0.0]
pool=m.TransportPool(m.ssh_command('ubuntu@example.com','key','known'),batch_size=3,max_age=10,idle_seconds=3,clock=lambda:now[0],background=False)
try:
 first=pool.acquire();other=pool.acquire();assert first is not other
 pool.release(first);pool.release(other)
 second=pool.acquire();assert second is first;pool.release(second)
 third=pool.acquire();assert third is first;pool.release(third)
 assert first not in pool.entries
 now[0]=4;pool.sweep();assert not pool.entries
 live=pool.acquire();now[0]=20;pool.sweep();assert live in pool.entries
 pool.release(live);assert not pool.entries
 healthy_entry=pool.acquire();bad_entry=pool.acquire()
 pool.release(bad_entry, healthy=False)
 assert bad_entry not in pool.entries and healthy_entry in pool.entries
 pool.release(healthy_entry, healthy=True)
 assert healthy_entry in pool.entries
finally:pool.close()
assert not m.Path(pool.root.name).exists()
`;
  const result = spawnSync(python, ['-B', '-c', script, source], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
});

test('PID网关校验新增CLI复用参数边界', { skip: !available }, () => {
  for (const extra of [['--batch-size', '0'], ['--batch-size', '101'], ['--max-age', '4'], ['--max-age', '601'], ['--idle-seconds', '0'], ['--idle-seconds', '301']]) {
    const result = spawnSync(python, ['-B', source, '--host', 'ubuntu@example.com', '--key', 'key', '--known-hosts', 'known', ...extra], { encoding: 'utf8', timeout: 10000 });
    assert.notEqual(result.status, 0, `expected failure for ${extra.join(' ')}`);
  }
});
