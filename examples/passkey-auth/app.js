/* Notion-style margin comments for a spec doc.
   Select text + Ctrl/Cmd+M -> margin comment. Reply / edit / resolve. Persists via serve.py. */
(function () {
  "use strict";
  const doc = document.getElementById("doc");
  const rail = document.getElementById("rail");
  const selBtn = document.getElementById("sel-btn");
  const drawer = document.getElementById("resolved-drawer");
  const rdList = document.getElementById("rd-list");

  let COMMENTS = [];
  let activeId = null;
  let draft = null; // {anchor}

  const ME = "reviewer";

  /* ---------- api ---------- */
  const J = { "Content-Type": "application/json" };
  const api = {
    list: () => fetch("/api/comments").then((r) => r.json()),
    create: (anchor, body) =>
      fetch("/api/comments", { method: "POST", headers: J, body: JSON.stringify({ anchor, body, author: ME }) }).then((r) => r.json()),
    reply: (id, body) =>
      fetch(`/api/comments/${id}/replies`, { method: "POST", headers: J, body: JSON.stringify({ body, author: ME }) }).then((r) => r.json()),
    patch: (id, patch) =>
      fetch(`/api/comments/${id}`, { method: "PATCH", headers: J, body: JSON.stringify(patch) }).then((r) => r.json()),
    del: (id) => fetch(`/api/comments/${id}`, { method: "DELETE" }).then((r) => r.json()),
  };

  /* ---------- utils ---------- */
  const esc = (s) =>
    (s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function toast(msg) {
    const t = document.getElementById("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove("show"), 1900);
  }
  function rel(iso) {
    const d = new Date(iso),
      s = (Date.now() - d.getTime()) / 1000;
    if (s < 60) return "now";
    if (s < 3600) return Math.floor(s / 60) + "m";
    if (s < 86400) return Math.floor(s / 3600) + "h";
    if (s < 604800) return Math.floor(s / 86400) + "d";
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  const initial = (a) => (a === "claude" ? "C" : (a || "?").charAt(0).toUpperCase());

  /* ---------- text indexing / anchoring ---------- */
  function buildIndex() {
    const w = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT, null);
    const map = [];
    let text = "",
      n;
    while ((n = w.nextNode())) {
      map.push({ node: n, start: text.length });
      text += n.nodeValue;
    }
    return { text, map };
  }
  function globalOffset(map, node, offset) {
    for (const m of map) if (m.node === node) return m.start + offset;
    return null;
  }
  function posToNode(map, pos) {
    let res = map[0];
    for (let i = 0; i < map.length; i++) {
      if (map[i].start <= pos) res = map[i];
      else break;
    }
    return { node: res.node, offset: Math.min(pos - res.start, res.node.nodeValue.length) };
  }
  function nearestSection(node) {
    let el = node.nodeType === 3 ? node.parentNode : node;
    while (el && el !== doc) {
      if (el.tagName === "SECTION" && el.id) return el.id;
      el = el.parentNode;
    }
    return "";
  }
  function anchorFromSelection(sel) {
    if (!sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (range.collapsed || !doc.contains(range.commonAncestorContainer)) return null;
    const { text, map } = buildIndex();
    const start = globalOffset(map, range.startContainer, range.startOffset);
    const end = globalOffset(map, range.endContainer, range.endOffset);
    if (start == null || end == null || end <= start) return null;
    return {
      quote: text.slice(start, end),
      start,
      end,
      before: text.slice(Math.max(0, start - 28), start),
      after: text.slice(end, end + 28),
      section: nearestSection(range.startContainer),
    };
  }
  function contextFind(text, a) {
    const idxs = [];
    let i = text.indexOf(a.quote);
    while (i >= 0) {
      idxs.push(i);
      i = text.indexOf(a.quote, i + 1);
    }
    if (!idxs.length) return -1;
    if (idxs.length === 1) return idxs[0];
    let best = idxs[0],
      bs = -1;
    for (const ix of idxs) {
      const b = text.slice(Math.max(0, ix - 28), ix),
        af = text.slice(ix + a.quote.length, ix + a.quote.length + 28);
      let s = 0;
      const bb = a.before || "",
        aa = a.after || "";
      for (let k = 1; k <= Math.min(b.length, bb.length); k++) {
        if (b[b.length - k] === bb[bb.length - k]) s++;
        else break;
      }
      for (let k = 0; k < Math.min(af.length, aa.length); k++) {
        if (af[k] === aa[k]) s++;
        else break;
      }
      if (s > bs) {
        bs = s;
        best = ix;
      }
    }
    return best;
  }
  function resolveAnchor(a) {
    const { text, map } = buildIndex();
    let start = a.start;
    if (!(typeof start === "number" && text.substr(start, a.quote.length) === a.quote)) start = contextFind(text, a);
    if (start < 0) return null;
    const s = posToNode(map, start),
      e = posToNode(map, start + a.quote.length);
    try {
      const r = document.createRange();
      r.setStart(s.node, s.offset);
      r.setEnd(e.node, e.offset);
      return r;
    } catch (_) {
      return null;
    }
  }
  function wrapRange(range, cid, extra) {
    const root = range.commonAncestorContainer;
    const cont = root.nodeType === 3 ? root.parentNode : root;
    const w = document.createTreeWalker(cont, NodeFilter.SHOW_TEXT, null);
    const sc = range.startContainer,
      so = range.startOffset,
      ec = range.endContainer,
      eo = range.endOffset;
    const inRange = [];
    let n;
    while ((n = w.nextNode())) if (range.intersectsNode(n)) inRange.push(n);
    const marks = [];
    for (const node of inRange) {
      const s = node === sc ? so : 0;
      const e = node === ec ? eo : node.nodeValue.length;
      if (s >= e) continue;
      // Already highlighted (e.g. a second comment on the same span)? Share the
      // existing mark — nesting splits the text into fragments and corrupts it.
      const existing = node.parentNode && node.parentNode.closest && node.parentNode.closest("mark.cmt-hl");
      if (existing) {
        const cids = (existing.dataset.cid || "").split(/\s+/).filter(Boolean);
        if (!cids.includes(cid)) {
          cids.push(cid);
          existing.dataset.cid = cids.join(" ");
        }
        marks.push(existing);
        continue;
      }
      let target = node;
      if (s > 0) target = node.splitText(s);
      if (e - s < target.nodeValue.length) target.splitText(e - s);
      const m = document.createElement("mark");
      m.className = "cmt-hl" + (extra ? " " + extra : "");
      m.dataset.cid = cid;
      target.parentNode.replaceChild(m, target);
      m.appendChild(target);
      marks.push(m);
    }
    return marks;
  }
  function clearMarks() {
    doc.querySelectorAll("mark.cmt-hl").forEach((m) => {
      const p = m.parentNode;
      while (m.firstChild) p.insertBefore(m.firstChild, m);
      p.removeChild(m);
    });
    doc.normalize();
  }
  function anchorAll() {
    clearMarks();
    for (const c of COMMENTS) {
      const r = resolveAnchor(c.anchor);
      if (r) wrapRange(r, c.id, c.resolved ? "resolved" : "");
      c._orphan = !r;
    }
    if (draft) {
      const r = resolveAnchor(draft.anchor);
      if (r) wrapRange(r, "draft", "draft");
    }
  }

  /* ---------- rail rendering ---------- */
  function avatar(author, small) {
    return `<span class="av ${author === "claude" ? "claude" : ""}">${initial(author)}</span>`;
  }
  function replyHTML(r) {
    return `<div class="reply">${avatar(r.author)}<div class="rb"><div class="head" style="margin:0 0 2px"><span class="who">${esc(
      r.author
    )}</span><span class="when">${rel(r.created_at)}</span></div><div class="body">${esc(r.body)}</div></div></div>`;
  }
  function cardHTML(c) {
    const replies = (c.replies || []).map(replyHTML).join("");
    const orphan = c._orphan ? `<span class="when" title="anchor text changed">⚠ unanchored</span>` : "";
    return `
      <div class="head">
        ${avatar(c.author)}
        <span class="who">${esc(c.author)}</span>
        <span class="when">${rel(c.created_at)} ${orphan}</span>
      </div>
      <div class="quote">${esc(c.anchor.quote)}</div>
      <div class="body" data-role="body">${esc(c.body)}</div>
      ${replies}
      <div class="acts">
        <button data-act="reply">Reply</button>
        <button data-act="edit">Edit</button>
        <button data-act="del">Delete</button>
        <button class="res ${c.resolved ? "on" : ""}" data-act="resolve">${c.resolved ? "✓ Resolved" : "Resolve"}</button>
      </div>`;
  }
  function draftCardHTML() {
    return `
      <div class="head">${avatar(ME)}<span class="who">${ME}</span><span class="when">new</span></div>
      <div class="quote">${esc(draft.anchor.quote)}</div>
      <textarea placeholder="Comment… (⌘↵ to save)" data-role="draft"></textarea>
      <div class="composer-acts">
        <button class="btn-primary" data-act="save">Comment</button>
        <button class="btn-ghost" data-act="cancel">Cancel</button>
      </div>`;
  }
  function renderRail() {
    rail.querySelectorAll(".cmt,.rail-empty").forEach((e) => e.remove());
    const open = COMMENTS.filter((c) => !c.resolved);
    if (!open.length && !draft) {
      const e = document.createElement("div");
      e.className = "rail-empty";
      e.innerHTML = `No comments yet.<br>Select text and press <kbd>⌘M</kbd> to add one.`;
      rail.appendChild(e);
    }
    for (const c of open) {
      const el = document.createElement("div");
      el.className = "cmt" + (c.id === activeId ? " active" : "");
      el.dataset.cid = c.id;
      el.innerHTML = cardHTML(c);
      rail.appendChild(el);
    }
    if (draft) {
      const el = document.createElement("div");
      el.className = "cmt active";
      el.dataset.cid = "draft";
      el.innerHTML = draftCardHTML();
      rail.appendChild(el);
    }
    layoutRail();
    if (draft) {
      const ta = rail.querySelector('[data-role="draft"]');
      if (ta) ta.focus();
    }
  }
  function layoutRail() {
    const railTop = rail.getBoundingClientRect().top + window.scrollY;
    const cards = [...rail.querySelectorAll(".cmt")];
    const items = cards
      .map((card) => {
        const cid = card.dataset.cid;
        const hl = doc.querySelector(`mark.cmt-hl[data-cid~="${cid}"]`);
        let y = hl ? hl.getBoundingClientRect().top + window.scrollY - railTop : Number(card.dataset.fy || railTop);
        return { card, y, hl };
      })
      .sort((a, b) => a.y - b.y);
    let prevBottom = -9999;
    for (const it of items) {
      const top = Math.max(it.y, prevBottom + 12);
      it.card.style.top = top + "px";
      prevBottom = top + it.card.offsetHeight;
    }
    rail.style.minHeight = Math.max(420, prevBottom + 60) + "px";
  }

  /* ---------- counts / drawer ---------- */
  function updateCounts() {
    const open = COMMENTS.filter((c) => !c.resolved).length;
    const res = COMMENTS.filter((c) => c.resolved).length;
    document.getElementById("open-count").textContent = open;
    document.getElementById("res-count").textContent = res;
  }
  function renderDrawer() {
    const resolved = COMMENTS.filter((c) => c.resolved);
    rdList.innerHTML = resolved.length
      ? resolved
          .map(
            (c) => `<div class="rc">
        <div class="quote">${esc(c.anchor.quote)}</div>
        <div class="body">${esc(c.body)}</div>
        ${(c.replies || []).map((r) => `<div class="body" style="color:var(--muted);margin-top:5px">↳ ${esc(r.author)}: ${esc(r.body)}</div>`).join("")}
        <button data-reopen="${c.id}">Reopen</button>
      </div>`
          )
          .join("")
      : `<div class="rail-empty">Nothing resolved yet.</div>`;
  }

  /* ---------- main refresh ---------- */
  async function refresh() {
    COMMENTS = (await api.list()).comments || [];
    anchorAll();
    renderRail();
    renderDrawer();
    updateCounts();
  }

  /* ---------- interactions ---------- */
  function setActive(cid) {
    activeId = cid;
    doc.querySelectorAll("mark.cmt-hl.active").forEach((m) => m.classList.remove("active"));
    rail.querySelectorAll(".cmt.active").forEach((c) => c.classList.remove("active"));
    if (!cid) return;
    doc.querySelectorAll(`mark.cmt-hl[data-cid~="${cid}"]`).forEach((m) => m.classList.add("active"));
    const card = rail.querySelector(`.cmt[data-cid="${cid}"]`);
    if (card) card.classList.add("active");
  }

  // click a highlight -> focus its card
  doc.addEventListener("click", (e) => {
    const m = e.target.closest("mark.cmt-hl");
    if (!m) return;
    const cid = (m.dataset.cid || "").split(" ")[0];
    setActive(cid);
    const card = rail.querySelector(`.cmt[data-cid="${cid}"]`);
    if (card) card.scrollIntoView({ behavior: "smooth", block: "center" });
  });

  // rail interactions (delegated)
  rail.addEventListener("click", async (e) => {
    const card = e.target.closest(".cmt");
    if (!card) return;
    const cid = card.dataset.cid;
    const btn = e.target.closest("button");

    if (!btn) {
      setActive(cid);
      if (cid !== "draft") {
        const hl = doc.querySelector(`mark.cmt-hl[data-cid~="${cid}"]`);
        if (hl) hl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      return;
    }
    const act = btn.dataset.act;

    if (cid === "draft") {
      if (act === "save") {
        const body = card.querySelector('[data-role="draft"]').value.trim();
        if (!body) return toast("Write something first");
        const anchor = draft.anchor;
        draft = null;
        await api.create(anchor, body);
        await refresh();
        toast("Comment added");
      } else if (act === "cancel") {
        draft = null;
        await refresh();
      }
      return;
    }

    if (act === "resolve") {
      const c = COMMENTS.find((x) => x.id === cid);
      await api.patch(cid, { resolved: !c.resolved });
      await refresh();
      toast(c.resolved ? "Reopened" : "Resolved");
    } else if (act === "del") {
      if (btn.dataset.confirm) {
        await api.del(cid);
        await refresh();
        toast("Deleted");
      } else {
        btn.dataset.confirm = "1";
        btn.textContent = "Confirm?";
        setTimeout(() => {
          if (btn.isConnected) {
            btn.textContent = "Delete";
            delete btn.dataset.confirm;
          }
        }, 2600);
      }
    } else if (act === "edit") {
      const bodyEl = card.querySelector('[data-role="body"]');
      const c = COMMENTS.find((x) => x.id === cid);
      bodyEl.innerHTML = `<textarea data-role="editbox">${esc(c.body)}</textarea>
        <div class="composer-acts"><button class="btn-primary" data-act="savedit">Save</button>
        <button class="btn-ghost" data-act="canceledit">Cancel</button></div>`;
      bodyEl.querySelector("textarea").focus();
      layoutRail();
    } else if (act === "savedit") {
      const v = card.querySelector('[data-role="editbox"]').value.trim();
      await api.patch(cid, { body: v });
      await refresh();
    } else if (act === "canceledit") {
      await refresh();
    } else if (act === "reply") {
      if (card.querySelector('[data-role="replybox"]')) return;
      const box = document.createElement("div");
      box.style.marginTop = "9px";
      box.innerHTML = `<textarea data-role="replybox" placeholder="Reply…"></textarea>
        <div class="composer-acts"><button class="btn-primary" data-act="sendreply">Reply</button>
        <button class="btn-ghost" data-act="cancelreply">Cancel</button></div>`;
      card.querySelector(".acts").before(box);
      box.querySelector("textarea").focus();
      layoutRail();
    } else if (act === "sendreply") {
      const v = card.querySelector('[data-role="replybox"]').value.trim();
      if (!v) return;
      await api.reply(cid, v);
      await refresh();
    } else if (act === "cancelreply") {
      await refresh();
    }
  });

  // keyboard: cmd/ctrl+enter saves draft/reply/edit
  rail.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      const ta = e.target.closest("textarea");
      if (!ta) return;
      const card = ta.closest(".cmt");
      const map = { draft: "save", editbox: "savedit", replybox: "sendreply" };
      const act = map[ta.dataset.role];
      if (act) card.querySelector(`[data-act="${act}"]`).click();
    }
  });

  /* ---------- selection -> compose ---------- */
  function startComposer() {
    const sel = window.getSelection();
    const a = anchorFromSelection(sel);
    if (!a) return toast("Select some text first");
    draft = { anchor: a };
    sel.removeAllRanges();
    hideSelBtn();
    anchorAll();
    renderRail();
  }
  function showSelBtn() {
    const sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return hideSelBtn();
    const r = sel.getRangeAt(0);
    if (!doc.contains(r.commonAncestorContainer)) return hideSelBtn();
    const rect = r.getBoundingClientRect();
    if (!rect.width) return hideSelBtn();
    selBtn.style.display = "inline-flex";
    selBtn.style.left = Math.max(12, rect.left + window.scrollX) + "px";
    selBtn.style.top = rect.bottom + window.scrollY + 9 + "px";
  }
  function hideSelBtn() {
    selBtn.style.display = "none";
  }
  document.addEventListener("mouseup", (e) => {
    if (e.target.closest("#sel-btn") || e.target.closest(".rail")) return;
    setTimeout(showSelBtn, 1);
  });
  document.addEventListener("mousedown", (e) => {
    if (!e.target.closest("#sel-btn")) hideSelBtn();
  });
  selBtn.addEventListener("click", startComposer);
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && (e.key === "m" || e.key === "M")) {
      e.preventDefault();
      startComposer();
    }
  });

  /* ---------- topbar ---------- */
  document.getElementById("btn-open").addEventListener("click", () => {
    const first = COMMENTS.find((c) => !c.resolved);
    if (!first) return toast("No open comments");
    const hl = doc.querySelector(`mark.cmt-hl[data-cid~="${first.id}"]`);
    (hl || rail.querySelector(".cmt")).scrollIntoView({ behavior: "smooth", block: "center" });
    setActive(first.id);
  });
  document.getElementById("btn-resolved").addEventListener("click", () => {
    renderDrawer();
    drawer.classList.add("open");
  });
  document.getElementById("rd-close").addEventListener("click", () => drawer.classList.remove("open"));
  rdList.addEventListener("click", async (e) => {
    const id = e.target.dataset && e.target.dataset.reopen;
    if (!id) return;
    await api.patch(id, { resolved: false });
    await refresh();
    toast("Reopened");
  });
  document.getElementById("btn-toggle-hl").addEventListener("click", function () {
    document.body.classList.toggle("no-hl");
    this.classList.toggle("on");
  });

  /* ---------- toc scrollspy ---------- */
  const links = [...document.querySelectorAll(".toc a")];
  const byId = {};
  links.forEach((a) => (byId[a.getAttribute("href").slice(1)] = a));
  const io = new IntersectionObserver(
    (ents) => {
      ents.forEach((en) => {
        if (en.isIntersecting) {
          links.forEach((l) => l.classList.remove("active"));
          if (byId[en.target.id]) byId[en.target.id].classList.add("active");
        }
      });
    },
    { rootMargin: "-15% 0px -70% 0px" }
  );
  document.querySelectorAll("section[id]").forEach((s) => io.observe(s));

  /* ---------- relayout triggers ---------- */
  let rt;
  window.addEventListener("resize", () => {
    clearTimeout(rt);
    rt = setTimeout(layoutRail, 120);
  });
  window.addEventListener("scroll", () => {}, { passive: true });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => layoutRail());
  window.addEventListener("load", () => setTimeout(layoutRail, 50));

  // inject .no-hl style once
  const st = document.createElement("style");
  st.textContent = "body.no-hl mark.cmt-hl{background:transparent!important}";
  document.head.appendChild(st);

  refresh();
})();

// extra style for the hide-highlights toggle handled inline above
