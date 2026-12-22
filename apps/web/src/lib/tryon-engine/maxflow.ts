// Dinic max-flow / min-cut. Kıyafeti üst/alt parçaya ayıran ızgara grafiği
// için (on binlerce düğüm) yeterince hızlıdır (~5-50 ms).
// Düğümler 0..n-1; kaynak ve hedef sınıfın S / T alanlarıdır.
export class MaxFlow {
  readonly S: number;
  readonly T: number;
  private readonly n: number;
  private to: Int32Array;
  private cap: Float32Array;
  private next: Int32Array;
  private readonly head: Int32Array;
  private m = 0;

  constructor(nodes: number, edgeHint: number) {
    this.n = nodes + 2;
    this.S = nodes;
    this.T = nodes + 1;
    const size = Math.max(16, edgeHint * 2);
    this.to = new Int32Array(size);
    this.cap = new Float32Array(size);
    this.next = new Int32Array(size);
    this.head = new Int32Array(this.n).fill(-1);
  }

  private grow() {
    const size = this.to.length * 2;
    const to = new Int32Array(size);
    to.set(this.to);
    this.to = to;
    const cap = new Float32Array(size);
    cap.set(this.cap);
    this.cap = cap;
    const next = new Int32Array(size);
    next.set(this.next);
    this.next = next;
  }

  /** u->v kapasitesi c, v->u kapasitesi rc. */
  addEdge(u: number, v: number, c: number, rc: number) {
    if (this.m + 2 > this.to.length) this.grow();
    this.to[this.m] = v;
    this.cap[this.m] = c;
    this.next[this.m] = this.head[u];
    this.head[u] = this.m++;
    this.to[this.m] = u;
    this.cap[this.m] = rc;
    this.next[this.m] = this.head[v];
    this.head[v] = this.m++;
  }

  /** Çözer; kaynak tarafında kalan düğümler 1 olan dizi döner. */
  solve(): Uint8Array {
    const { n, S, T, to, cap, next, head } = this;
    const level = new Int32Array(n);
    const it = new Int32Array(n);
    const queue = new Int32Array(n);
    const stackNode = new Int32Array(n);
    const stackEdge = new Int32Array(n);
    const EPS = 1e-6;
    for (;;) {
      level.fill(-1);
      level[S] = 0;
      let qh = 0;
      let qt = 0;
      queue[qt++] = S;
      while (qh < qt) {
        const u = queue[qh++];
        for (let e = head[u]; e !== -1; e = next[e]) {
          const v = to[e];
          if (cap[e] > EPS && level[v] < 0) {
            level[v] = level[u] + 1;
            queue[qt++] = v;
          }
        }
      }
      if (level[T] < 0) break;
      it.set(head);
      // Yinelemeli DFS ile engelleyici akış.
      for (;;) {
        let sp = 0;
        stackNode[0] = S;
        let found = false;
        while (sp >= 0) {
          const u = stackNode[sp];
          if (u === T) {
            found = true;
            break;
          }
          let advanced = false;
          for (let e = it[u]; e !== -1; e = next[e]) {
            const v = to[e];
            if (cap[e] > EPS && level[v] === level[u] + 1) {
              it[u] = e;
              stackEdge[sp] = e;
              stackNode[++sp] = v;
              advanced = true;
              break;
            }
            it[u] = next[e];
          }
          if (!advanced) {
            level[u] = -1;
            sp--;
          }
        }
        if (!found) break;
        let f = Infinity;
        for (let i = 0; i < sp; i++) if (cap[stackEdge[i]] < f) f = cap[stackEdge[i]];
        for (let i = 0; i < sp; i++) {
          cap[stackEdge[i]] -= f;
          cap[stackEdge[i] ^ 1] += f;
        }
      }
    }
    const side = new Uint8Array(n);
    for (let i = 0; i < n; i++) side[i] = level[i] >= 0 ? 1 : 0;
    return side;
  }
}
