'use strict';
const fs = require('fs');
const path = require('path');

/** Small JSON file with delayed, atomic writes. */
class Store {
  constructor(dir) {
    this.file = path.join(dir, 'state.json');
  }

  load() {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return v && typeof v === 'object' ? v : {};
    } catch { return {}; }
  }

  save(getValue) {
    this.pending = getValue;
    this.timer ??= setTimeout(() => this.flush(), 400);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending) return;
    const value = this.pending();
    this.pending = null;
    try {
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(value, null, 1));
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (e) {
      console.error(`Could not save the room layout: ${e.message}`);
    }
  }
}

module.exports = { Store };
