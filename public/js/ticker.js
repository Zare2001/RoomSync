// A worker that only waits: the timers of a hidden page run once a second or even once a minute, those of a worker go on.
self.onmessage = ({ data: [id, ms] }) => { setTimeout(() => self.postMessage(id), ms); };
