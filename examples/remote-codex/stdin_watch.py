"""Watch a transport's raw stdin descriptor without holding buffered-reader locks."""
import os
import select
import sys
import threading

class StdinWatch:
    """Call back on transport input or EOF; close waits for the watcher to finish."""
    def __init__(self, callback):
        self._callback=callback
        self._stopped=threading.Event()
        self._fd=sys.stdin.fileno()
        self._thread=threading.Thread(target=self._run,daemon=True)
        self._thread.start()

    def _run(self):
        while not self._stopped.is_set():
            try:ready=select.select([self._fd],[],[],0.2)[0]
            except OSError:
                if not self._stopped.is_set():self._callback()
                return
            if not ready:continue
            try:os.read(self._fd,1)
            except OSError:
                if not self._stopped.is_set():self._callback()
                return
            if not self._stopped.is_set():self._callback()
            return

    def close(self):
        """Stop polling and wait for an in-flight callback before interpreter shutdown."""
        self._stopped.set()
        self._thread.join()
