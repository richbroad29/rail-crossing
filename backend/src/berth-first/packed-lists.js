'use strict';
// Many short lists of whole numbers, each under a name, held in two blocks of memory instead of one object a list
// (Rich 30 Dec 2026, "pack the train records": a crossing's past runs are ~14,000 lists, and as a Map of arrays most of the
// memory was the lists' own upkeep, not the numbers). Read-only once built: to change it, build another (`merged`).
//   names: every name, sorted, end to end in one Buffer; nameAt[i] .. nameAt[i + 1] is the i-th
//   vals:  every list, end to end, in the names' order;  valAt[i] .. valAt[i + 1] is the i-th name's
// A name is found by halving: ~14 comparisons, for something asked a few times a minute.
class PackedLists {
  constructor(names, nameAt, vals, valAt) { this.names = names; this.nameAt = nameAt; this.vals = vals; this.valAt = valAt; }

  static get EMPTY() { return new PackedLists(Buffer.alloc(0), new Int32Array(1), new Int32Array(0), new Int32Array(1)); }

  get size() { return this.nameAt.length - 1; }
  name(i) { return this.names.toString('utf8', this.nameAt[i], this.nameAt[i + 1]); }
  list(i) { return this.vals.subarray(this.valAt[i], this.valAt[i + 1]); }

  // The list under `name`, or null. A view of the block, not a copy: read it, never write it.
  get(name) {
    const want = Buffer.from(name, 'utf8');
    let lo = 0, hi = this.size - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, c = want.compare(this.names, this.nameAt[mid], this.nameAt[mid + 1]);
      if (c === 0) return this.list(mid);
      if (c < 0) hi = mid - 1; else lo = mid + 1;
    }
    return null;
  }

  /**
   * A new store: this one's lists with `more`'s (Map name -> array of numbers) after them.
   * `keep(list)`, if given, says what stays of each joined list: an array (or typed array); an empty one drops the name.
   */
  merged(more, keep = null) {
    const fresh = [...more.keys()].map(k => [k, Buffer.from(k, 'utf8')]).sort((a, b) => Buffer.compare(a[1], b[1]));
    const names = [], lists = [];
    let i = 0, j = 0, nameLen = 0, valLen = 0;
    const take = (name, list) => {
      const l = keep ? keep(list) : list;
      if (!l.length) return;
      names.push(name); lists.push(l); nameLen += name.length; valLen += l.length;
    };
    while (i < this.size || j < fresh.length) {
      const mine = i < this.size ? this.names.subarray(this.nameAt[i], this.nameAt[i + 1]) : null;
      const c = !mine ? 1 : j >= fresh.length ? -1 : mine.compare(fresh[j][1]);
      if (c < 0) { take(mine, this.list(i)); i++; continue; }
      const add = more.get(fresh[j][0]);
      if (c > 0) take(fresh[j][1], add);
      else {
        const had = this.list(i), both = new Int32Array(had.length + add.length);
        both.set(had); both.set(add, had.length);
        take(mine, both); i++;
      }
      j++;
    }
    const outNames = Buffer.allocUnsafeSlow(nameLen), nameAt = new Int32Array(names.length + 1), vals = new Int32Array(valLen), valAt = new Int32Array(names.length + 1);
    let n = 0, v = 0;
    for (let k = 0; k < names.length; k++) {
      nameAt[k] = n; valAt[k] = v;
      outNames.set(names[k], n); vals.set(lists[k], v);
      n += names[k].length; v += lists[k].length;
    }
    nameAt[names.length] = n; valAt[names.length] = v;
    return new PackedLists(outNames, nameAt, vals, valAt);
  }

  get bytes() { return this.names.length + this.nameAt.byteLength + this.vals.byteLength + this.valAt.byteLength; }
}

module.exports = { PackedLists };
