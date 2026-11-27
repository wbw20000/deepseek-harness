"""Own the sandboxed file service and its authenticated SSH reverse tunnel."""
from pathlib import Path
import fcntl
import json
import os
import signal
import subprocess
import threading
import time
import urllib.request
import uuid

runtime=Path(__file__).parent
config=json.loads((runtime/'config.json').read_text())
lock=(runtime/'service.lock').open('w')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
environment={'PATH':'/opt/homebrew/bin:/usr/bin:/bin','HOME':str(runtime/'sandbox-home'),
             'TMPDIR':str(runtime/'tmp'),'LANG':'en_US.UTF-8'}
ssh_environment={'PATH':'/usr/bin:/bin','HOME':str(Path.home()),'LANG':'en_US.UTF-8'}
ssh=['/usr/bin/ssh','-F',config['remote']['ssh_config'],'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
     '-o','ConnectTimeout=10','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3']
children=[]
stopping=False
privacy_ready=False
inventory_checked=0
status_lock=threading.Lock()
def publish_status(files_ready, tunnel_ready, tunnel=None):
    with status_lock:
        if tunnel is not None and tunnel.poll() is not None:tunnel_ready=False
        value={'files_ready':files_ready,'tunnel_ready':tunnel_ready,'privacy_ready':privacy_ready,'updated_at':time.time()}
        temporary=runtime/('status.'+uuid.uuid4().hex+'.tmp')
        try:
            temporary.write_text(json.dumps(value))
            os.replace(temporary,runtime/'status.json')
        finally:
            if temporary.exists():temporary.unlink()
def refresh_inventory():
    global privacy_ready,inventory_checked
    try:
        result=subprocess.run(['/opt/homebrew/bin/node',str(runtime/'privacy/collect.mjs')],capture_output=True,text=True,timeout=20,
            env={'PATH':'/opt/homebrew/bin:/usr/bin:/bin','HOME':config['localHome'],'LANG':'en_US.UTF-8'})
        privacy_ready=result.returncode==0 and json.loads(result.stdout).get('ready') is True
    except (OSError,ValueError,subprocess.TimeoutExpired):privacy_ready=False
    if not privacy_ready:
        temporary=Path(config['privacy']['policyPath']+'.'+uuid.uuid4().hex)
        try:
            with temporary.open('x') as file:
                temporary.chmod(0o600);file.write('{"ready":false}\n')
            os.replace(temporary,config['privacy']['policyPath'])
        except OSError:
            # A filesystem failure leaves the checker's policy-expiry limit in force.
            if temporary.exists():temporary.unlink()
    inventory_checked=time.monotonic()
def stop(*args):
    global stopping
    stopping=True
    for process in children:
        if process.poll() is None:
            if process.stdin:process.stdin.close()
            try:process.terminate()
            except ProcessLookupError:pass
signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
http=urllib.request.build_opener(urllib.request.ProxyHandler({}))
try:
    refresh_inventory()
    if not privacy_ready:raise SystemExit('Local privacy inventory is unavailable; no private tunnel was started.')
    log=(runtime/'logs/files.log').open('a')
    service=subprocess.Popen(['/usr/bin/sandbox-exec','-f',str(runtime/'files.sb'),'/opt/homebrew/bin/node',str(runtime/'file-server.mjs')],cwd=runtime,env=environment,stdout=log,stderr=log)
    children.append(service)
    for attempt in range(40):
        if service.poll() is not None:raise SystemExit('Restricted file service failed to start.')
        try:
            with http.open('http://127.0.0.1:7677/health',timeout=1) as response:
                if json.load(response).get('filesOnly'):break
        except OSError:time.sleep(0.25)
    else:raise SystemExit('Restricted file service did not become ready.')
    while not stopping:
        publish_status(True,False)
        tunnel_log=(runtime/'logs/tunnel.log').open('a')
        tunnel=subprocess.Popen(ssh+['-T','-o','ExitOnForwardFailure=yes','-R','127.0.0.1:17677:127.0.0.1:7677',config['remote']['host'],'python3 /opt/dsh-remote-codex/bridge/tunnel-session.py'],env=ssh_environment,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=tunnel_log,text=True)
        children.append(tunnel)
        for attempt in range(40):
            if tunnel.poll() is not None:break
            import select
            if select.select([tunnel.stdout],[],[],0.25)[0]:
                line=tunnel.stdout.readline()
                try:ready=json.loads(line).get('ready') is True
                except ValueError:ready=False
                break
        else:ready=False
        if tunnel.poll() is not None:ready=False
        if not ready and tunnel.poll() is None:tunnel.terminate()
        tunnel_exited=threading.Event()
        watcher_errors=[]
        def watch_tunnel(process, exited):
            process.wait()
            try:publish_status(True,False)
            except OSError as error:watcher_errors.append(error)
            finally:exited.set()
        watcher=threading.Thread(target=watch_tunnel,args=(tunnel,tunnel_exited),daemon=True)
        watcher.start()
        while not stopping and tunnel.poll() is None and service.poll() is None:
            if time.monotonic()-inventory_checked>=config['privacy']['refreshSeconds']:refresh_inventory()
            publish_status(True,ready,tunnel)
            tunnel_exited.wait(2)
        if tunnel.poll() is None:
            tunnel.stdin.close();tunnel.terminate()
        try:tunnel.wait(timeout=10)
        except subprocess.TimeoutExpired:tunnel.kill();tunnel.wait()
        watcher.join(timeout=10)
        if watcher.is_alive():raise SystemExit('Tunnel status watcher did not stop.')
        if watcher_errors:raise SystemExit('Tunnel status could not be updated.')
        children.remove(tunnel);tunnel_log.close()
        if service.poll() is not None:raise SystemExit('Restricted file service stopped.')
        if not stopping:time.sleep(3)
finally:
    stop()
    for process in children:
        try:process.wait(timeout=10)
        except subprocess.TimeoutExpired:process.kill();process.wait()
    publish_status(False,False)
