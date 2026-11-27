"""Pinned jump-host transport with no direct-connect fallback."""
from pathlib import Path
import json

def command(admin=False):
    config=json.loads((Path(__file__).parent/'config.json').read_text())
    return ['/usr/bin/ssh','-F',config['remote']['ssh_config'],'-T',
            config['remote']['admin_host'] if admin else config['remote']['host']]
