import { canCaptureGmailUrl, captureGmailPdf, isGmailUrl, resetGmailConnection, searchGmailMessages } from "./gmail.js?v=5";

// Supabase browser SDK 2.119.0, vendored with its MIT license.
const cloud = window.supabase.createClient(
  "https://fgomaujsdblpzxhnnqrg.supabase.co",
  "sb_publishable_JOUqLZDnfGu_yCa6k6FVDQ_AYwpr72i",
  { auth: { storageKey: "pm04.supabase.session" } }
);
const cacheKey = "pm04.workspace";
const projectOrder = ["sample", "empty"];
const touchLayout = matchMedia("(hover: none)");
const android = navigator.userAgentData?.platform === "Android" || /Android/i.test(navigator.userAgent);
const $ = (id) => document.getElementById(id);
const { database, saved, legacyCache } = await loadWorkspaceCache();
let workspace = saved?.workspace || {
  title: "",
  projects: {
    sample: {
      title: "Website launch",
      tasks: {
        brief: { name: "Draft the project brief", due: "2026-12-02", complete: true, description: "Summarize the goals, scope, and timeline.", notes: {}, urls: {} },
        review: { name: "Review the homepage", due: "2026-12-09", complete: false, description: "", notes: {}, urls: {} },
        publish: { name: "Publish the website", due: "2026-12-16", complete: false, description: "", notes: {}, urls: {} }
      }
    },
    empty: { title: "", tasks: {} }
  }
};
let pending = saved?.pending || [];
let storageProblem = false;
let userId = null;
let syncProblem = false;
let sessionReady = false;
let syncing = false;
let syncAgain = false;
let syncTimer;
let workspaceChannel;
let lastRevision = 0;
let realtimeReady = false;
let lastSyncAttempt = 0;
let needsRender = false;
const gmailCaptures = new Map();
let draggedTask;
let ganttViewportWidth = 0;
const taskDrafts = new Map();

function blankProject() {
  return { title: "", tasks: {} };
}

function isBlankProject(project) {
  return !project.title.trim() && !project.description?.trim() &&
    ![project.tasks, project.notes, project.urls].some((entries) => entries && Object.keys(entries).length);
}

function orderedProjectIds(target) {
  const ids = Object.keys(target.projects);
  const additional = ids.filter((id) => !projectOrder.includes(id))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  return [...new Set([...(target.projectOrder || []), ...projectOrder, ...additional])]
    .filter((id) => Object.hasOwn(target.projects, id));
}

function projectEntries(target, archive = false) {
  const ids = orderedProjectIds(target);
  const entries = ids.map((id) => [id, target.projects[id]]);
  if (archive) {
    return entries.flatMap(([id, project]) => {
      if (project.archived) return [[id, project]];
      const tasks = Object.fromEntries(Object.entries(project.tasks).filter(([, task]) => task.archived));
      return Object.keys(tasks).length ? [[id, { ...project, tasks }]] : [];
    });
  }
  const active = entries.filter(([, project]) => !project.archived);
  const lastUsed = active.findLastIndex(([, project]) => !isBlankProject(project));
  const visible = active.slice(0, lastUsed + 2).map(([id, project]) => [id, {
    ...project, tasks: Object.fromEntries(Object.entries(project.tasks).filter(([, task]) => !task.archived))
  }]);
  if (lastUsed + 1 < active.length) return visible;
  const lastNumber = [...ids, ...(target.deletedProjects || [])]
    .reduce((max, id) => Math.max(max, Number(/^project-(\d+)$/.exec(id)?.[1]) || 0), projectOrder.length);
  return [...visible, ["project-" + (lastNumber + 1), blankProject()]];
}

function apply(target, { path, value, move, projectMove, ganttMove }) {
  if (ganttMove) {
    moveGanttTask(target, ganttMove);
    return;
  }
  if (projectMove) {
    const { id, anchor, after } = projectMove;
    const ids = orderedProjectIds(target);
    if (!ids.includes(id) || !ids.includes(anchor) || id === anchor) return;
    ids.splice(ids.indexOf(id), 1);
    ids.splice(ids.indexOf(anchor) + Number(after), 0, id);
    target.projectOrder = ids;
    return;
  }
  if (move) {
    moveTask(target, move);
    return;
  }
  if (path.at(-3) === "urls" && (path.length === 5 || path.length === 7)) {
    const urls = path.slice(0, -2).reduce((node, key) => node?.[key], target);
    const id = path.at(-2);
    if (typeof urls?.[id] === "string") urls[id] = { address: urls[id], name: "" };
  }
  const [root, projectId, field] = path;
  if (root === "bookmarks") target.bookmarks ||= {};
  if (root === "projects" && target.deletedProjects?.includes(projectId)) return;
  if (root === "projects" && path.length === 2 && value === null) {
    delete target.projects[projectId];
    target.deletedProjects = [...(target.deletedProjects || []), projectId];
    if (target.projectOrder) target.projectOrder = target.projectOrder.filter((id) => id !== projectId);
    return;
  }
  const startsProject = field === "title" || field === "description" || field === "archived" ||
    (path.length === 4 && ["tasks", "notes", "urls"].includes(field));
  if (root === "projects" && startsProject && value !== null && /^project-\d+$/.test(projectId) &&
    !Object.hasOwn(target.projects, projectId)) {
    target.projects[projectId] = blankProject();
  }
  const project = root === "projects" && target.projects[projectId];
  if (project && value !== null && (field === "notes" || field === "urls")) project[field] ||= {};
  const parent = path.slice(0, -1).reduce((node, key) => node?.[key], target);
  if (!parent) return;
  const key = path.at(-1);
  if (path.at(-3) === "urls") {
    if (key === "gmailPdf" && httpUrl(parent.address) !== value?.address) return;
    if (key === "address" && parent.gmailPdf?.address !== httpUrl(value || "")) delete parent.gmailPdf;
  }
  if (value === null) delete parent[key];
  else {
    const next = structuredClone(value);
    if (path.at(-2) === "notes" && typeof next === "object" && Object.hasOwn(next, "html") &&
      Number.isFinite(Date.parse(parent[key]?.timestamp))) {
      next.timestamp = parent[key].timestamp;
    }
    parent[key] = next;
  }
}

async function loadWorkspaceCache() {
  let database;
  try {
    database = await new Promise((resolve, reject) => {
      const request = indexedDB.open("pm04", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("cache");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const saved = await new Promise((resolve, reject) => {
      const request = database.transaction("cache").objectStore("cache").get(cacheKey);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (saved) return { database, saved };
  } catch {
    database?.close();
    database = undefined;
  }
  try {
    const legacyCache = localStorage.getItem(cacheKey);
    return { database, saved: JSON.parse(legacyCache), legacyCache };
  } catch {
    return { database };
  }
}

async function persist() {
  try {
    if (database) {
      await new Promise((resolve, reject) => {
        const transaction = database.transaction("cache", "readwrite");
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error);
        transaction.objectStore("cache").put({ workspace, pending }, cacheKey);
      });
    } else {
      localStorage.setItem(cacheKey, JSON.stringify({ workspace, pending }));
    }
    if (storageProblem) {
      storageProblem = false;
      showSyncControls();
    }
    return true;
  } catch {
    storageProblem = true;
    showSyncControls();
    return false;
  }
}

function edit(path, value) {
  saveOperation({ path, value });
}

function saveOperation(...operations) {
  for (const operation of operations) apply(workspace, operation);
  pending.push(...operations);
  persist();
  showSyncControls();
  queueSync();
}

function node(tag, properties = {}, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children);
  return element;
}

function label(element, text) {
  element.setAttribute("aria-label", text);
  return element;
}

function button(text, onclick, className = "secondary") {
  return node("button", { type: "button", textContent: text, onclick, className });
}

function editor(tag, value, path, options = {}) {
  return node(tag, {
    value,
    oninput(event) { edit(path, event.currentTarget.value); },
    ...options
  });
}

function today() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())).toISOString().slice(0, 10);
}

function daysLeft(date) {
  return date ? (Date.parse(date) - Date.parse(today())) / 86400000 : null;
}

function taskDaysLeft(task) {
  return task.complete ? task.completedDays ?? null : daysLeft(task.due);
}

function compareDueDates(a, b) {
  return (a.due ? Date.parse(a.due) : Infinity) - (b.due ? Date.parse(b.due) : Infinity) || 0;
}

function orderedTasks(project) {
  const positions = new Map((project.order || []).map((id, index) => [id, index]));
  return Object.entries(project.tasks).sort(([idA, a], [idB, b]) =>
    compareDueDates(a, b) ||
    (positions.get(idA) ?? Infinity) - (positions.get(idB) ?? Infinity) || 0
  );
}

function canDrop(task, destination, taskId, anchor) {
  return task && destination && taskId !== anchor && (!anchor || task.due === destination.tasks[anchor]?.due);
}

function moveTask(target, { from, taskId, to, anchor, after }) {
  const source = target.projects[from];
  const destination = target.projects[to] || projectEntries(target).find(([id]) => id === to)?.[1];
  const task = source?.tasks[taskId];
  if (!canDrop(task, destination, taskId, anchor)) return;
  const order = orderedTasks(destination).map(([id]) => id).filter((id) => id !== taskId);
  const index = order.indexOf(anchor);
  order.splice(index < 0 ? order.length : index + Number(after), 0, taskId);
  if (source !== destination) {
    target.projects[to] = destination;
    destination.tasks[taskId] = task;
    delete source.tasks[taskId];
    if (source.order) source.order = source.order.filter((id) => id !== taskId);
  }
  destination.order = order;
}

function ganttTasks(target, projects, all) {
  const tasks = projects.flatMap(([id, project]) => orderedTasks(project).map(([taskId, task]) => ({
    id, taskId, task, key: id + "/" + taskId, projectName: project.title || "Untitled project", dueDay: Date.parse(task.due)
  }))).sort((a, b) => compareDueDates(a.task, b.task));
  if (!all || !target.ganttOrder) return tasks;
  const days = new Map();
  for (const row of tasks) {
    if (!days.has(row.task.due)) days.set(row.task.due, []);
    days.get(row.task.due).push(row);
  }
  return Array.from(days).flatMap(([due, rows]) => {
    const order = target.ganttOrder[due];
    if (!order) return rows;
    const positions = new Map(order.map((key, index) => [key, index]));
    const byProject = new Map();
    for (const row of rows) {
      if (!byProject.has(row.id)) byProject.set(row.id, []);
      byProject.get(row.id).push(row);
    }
    // The combined chart remembers project interleaving. Each project's own task order still applies.
    return rows.sort((a, b) => (positions.get(a.key) ?? Infinity) - (positions.get(b.key) ?? Infinity) || 0)
      .map((row) => byProject.get(row.id).shift());
  });
}

function moveGanttTask(target, { from, taskId, to, anchor, after }) {
  const due = target.projects[from]?.tasks[taskId]?.due;
  if (!due || due !== target.projects[to]?.tasks[anchor]?.due || (from === to && taskId === anchor)) return;
  const sameDay = ganttTasks(target, projectEntries(target), true).filter((row) => row.task.due === due);
  const index = sameDay.findIndex((row) => row.id === from && row.taskId === taskId);
  if (index < 0) return;
  const [moved] = sameDay.splice(index, 1);
  const anchorIndex = sameDay.findIndex((row) => row.id === to && row.taskId === anchor);
  if (anchorIndex < 0) return;
  sameDay.splice(anchorIndex + Number(after), 0, moved);
  (target.ganttOrder ||= {})[due] = sameDay.map((row) => row.key);
  const projectRows = sameDay.filter((row) => row.id === from);
  const projectIndex = projectRows.indexOf(moved);
  const next = projectRows[projectIndex + 1];
  const neighbor = next || projectRows[projectIndex - 1];
  if (neighbor) moveTask(target, { from, taskId, to: from, anchor: neighbor.taskId, after: !next });
}

function enableTouchDrag(surface, { canStart = () => true, arm, move, finish }) {
  let touch;
  function clear() {
    clearTimeout(touch?.timer);
    touch = undefined;
  }
  surface.addEventListener("touchstart", (event) => {
    if (event.touches.length !== 1 || !canStart(event.target)) return;
    const { clientX: x, clientY: y, identifier } = event.touches[0];
    clear();
    touch = { x, y, identifier, armed: false };
    touch.timer = setTimeout(() => {
      touch.armed = true;
      arm(touch);
    }, 325);
  }, { passive: true });
  surface.addEventListener("touchmove", (event) => {
    if (!touch) return;
    const point = Array.from(event.touches).find(({ identifier }) => identifier === touch.identifier);
    if (!point) return;
    const dx = point.clientX - touch.x;
    const dy = point.clientY - touch.y;
    if (!touch.armed) {
      if (Math.hypot(dx, dy) > 10) clear();
      return;
    }
    if (event.cancelable) event.preventDefault();
    move(point, dx, dy);
  }, { passive: false });
  surface.addEventListener("touchend", (event) => {
    if (!touch || !Array.from(event.changedTouches).some(({ identifier }) => identifier === touch.identifier)) return;
    const armed = touch.armed;
    clear();
    if (!armed) return;
    if (event.cancelable) event.preventDefault();
    finish(true);
  }, { passive: false });
  surface.addEventListener("touchcancel", () => {
    const armed = touch?.armed;
    clear();
    if (armed) finish(false);
  });
  surface.addEventListener("contextmenu", (event) => {
    if (touchLayout.matches && canStart(event.target)) event.preventDefault();
  });
}

function taskDropPosition(source, row, projectId, anchor, clientY) {
  const task = workspace.projects[source.from]?.tasks[source.taskId];
  const destination = workspace.projects[projectId] || (!anchor && blankProject());
  if (!canDrop(task, destination, source.taskId, anchor)) return null;
  const bounds = row.getBoundingClientRect();
  return anchor && clientY >= bounds.top + bounds.height / 2 ? "after" : "before";
}

function enableDrop(row, projectId, anchor) {
  row.dataset.dropProject = projectId;
  if (anchor) row.dataset.dropTask = anchor;
  row.ondragover = (event) => {
    if (!draggedTask) return;
    const position = taskDropPosition(draggedTask, row, projectId, anchor, event.clientY);
    if (!position) {
      delete row.dataset.drop;
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    row.dataset.drop = position;
  };
  row.ondragleave = (event) => {
    if (!row.contains(event.relatedTarget)) delete row.dataset.drop;
  };
  row.ondrop = (event) => {
    const position = row.dataset.drop;
    delete row.dataset.drop;
    if (!draggedTask || !position) return;
    event.preventDefault();
    saveOperation({ move: { ...draggedTask, to: projectId, anchor, after: position === "after" } });
    draggedTask = undefined;
    render();
  };
}

function enableTaskTouch(link, sourceRow, source) {
  let target;
  enableTouchDrag(link, {
    arm: () => { sourceRow.dataset.taskDragging = ""; },
    move(point) {
      if (target) delete target.row.dataset.drop;
      target = undefined;
      const row = document.elementFromPoint(point.clientX, point.clientY)?.closest("tr[data-drop-project]");
      if (!row) return;
      const { dropProject: to, dropTask: anchor } = row.dataset;
      const position = taskDropPosition(source, row, to, anchor, point.clientY);
      if (!position) return;
      row.dataset.drop = position;
      target = { row, to, anchor, after: position === "after" };
    },
    finish(drop) {
      delete sourceRow.dataset.taskDragging;
      if (target) {
        delete target.row.dataset.drop;
        if (drop) {
          const { to, anchor, after } = target;
          saveOperation({ move: { ...source, to, anchor, after } });
        }
        target = undefined;
        if (drop) render();
      }
      if (needsRender) render();
    }
  });
}

function calendarInput(value, caption, onChange, onKeydown, onInput) {
  return label(node("input", {
    type: "date",
    value,
    onkeydown: onKeydown || null,
    oninput: onInput || null,
    onchange(event) {
      onInput?.();
      onChange(event.currentTarget.value);
    },
    onclick(event) {
      const date = event.currentTarget;
      if (!date.showPicker) return;
      try {
        date.showPicker();
        event.preventDefault();
      } catch { /* Leave the browser's native click behavior available. */ }
    }
  }), caption);
}

const monthDayFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const weekdayFormat = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });

function formattedDate(date) {
  return monthDayFormat.format(date) + " - " + weekdayFormat.format(date);
}

function dateCell(value, caption, onChange, onKeydown) {
  const display = node("span");
  const updateDisplay = () => {
    display.textContent = date.value
      ? formattedDate(date.valueAsNumber)
      : "Set date";
  };
  const date = calendarInput(value, caption, onChange, onKeydown, updateDisplay);
  updateDisplay();
  const cell = node("td", {}, node("div", { className: "date" }, display, date));
  cell.onclick = (event) => { if (event.target !== date) date.click(); };
  return cell;
}

function projectCard(id, project, prefix) {
  const path = ["projects", id];
  const tasks = orderedTasks(project);
  const title = node("a", {
    className: "project-title", href: "#" + prefix + "project/" + id, draggable: false
  }, project.title || "Untitled project");
  const heading = node("div", { className: "project-head" },
    button("Gantt", () => { location.hash = prefix + "gantt/project/" + id; }, "gantt-button"),
    node("h2", {}, title),
    button("Gantt All", () => { location.hash = prefix + "gantt/all/" + id; }, "gantt-button"));
  const sort = button("Days Left", () => { edit([...path, "order"], null); render(); }, "sort-days");
  sort.title = "Reset same-day order";
  const daysHeader = node("th", { scope: "col" }, sort);
  daysHeader.setAttribute("aria-sort", "ascending");
  const table = node("table", {}, node("thead", {},
    node("tr", {}, label(node("th", { scope: "col" }), "Complete"),
      node("th", { scope: "col" }, "Task"), node("th", { scope: "col" }, "Due Date"), daysHeader)
  ));
  const body = node("tbody");
  for (const [taskId, task] of tasks) {
    const taskPath = [...path, "tasks", taskId];
    const days = taskDaysLeft(task);
    const complete = label(node("input", {
      type: "checkbox", checked: task.complete,
      onchange(event) {
        const checked = event.currentTarget.checked;
        saveOperation(
          { path: [...taskPath, "complete"], value: checked },
          { path: [...taskPath, "completedDays"], value: checked ? daysLeft(task.due) : null }
        );
        render();
      }
    }), "Complete " + task.name);
    const href = "#" + prefix + "task/" + id + "/" + taskId;
    const link = touchLayout.matches ? button(task.name, () => { location.hash = href; }, "task-link")
      : node("a", { href, className: "task-link", draggable: false }, task.name);
    addDocumentFlag(link, task);
    const row = node("tr", {
      className: task.complete ? "done" : days < 0 ? "overdue" : "",
      draggable: !prefix && !touchLayout.matches,
      ondragstart(event) {
        draggedTask = { from: id, taskId };
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", task.name);
      },
      ondragend() {
        draggedTask = undefined;
        $("view").querySelectorAll("tr[data-drop]").forEach((row) => delete row.dataset.drop);
      }
    },
      node("td", {}, complete), node("td", {}, link), dateCell(task.due, "Due date for " + task.name, (due) => {
        edit([...taskPath, "due"], due);
        render();
      }),
      node("td", {}, days === null ? "—" : String(days))
    );
    if (!prefix) {
      enableDrop(row, id, taskId);
      if (touchLayout.matches) enableTaskTouch(link, row, { from: id, taskId });
    }
    body.append(row);
  }
  table.append(body);
  const card = node("section", { className: "project" }, heading, table);
  if (prefix) return card;
  const draft = taskDrafts.get(id) || { name: "", due: "" };
  taskDrafts.set(id, draft);
  function addTask(event) {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    const taskName = name.value.trim();
    if (!taskName) return;
    edit([...path, "tasks", crypto.randomUUID()], {
      name: taskName, due: draftDate.querySelector("input").value || today(),
      complete: false, description: "", notes: {}, urls: {}
    });
    taskDrafts.delete(id);
    render();
    $(name.id).focus();
  }
  const name = label(node("input", {
    id: "new-task-" + id,
    className: "new-task",
    placeholder: "New task",
    enterKeyHint: "enter",
    maxLength: 180,
    value: draft.name,
    oninput() { draft.name = name.value; },
    onkeydown: addTask
  }), "New task");
  const draftDate = dateCell(draft.due, "Due date for new task", (due) => { draft.due = due; }, addTask);
  const newRow = node("tr", { className: "new-task-row" },
    node("td"), node("td", {}, name), draftDate, node("td"));
  enableDrop(newRow, id);
  body.append(newRow);
  return card;
}

function httpUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch { return ""; }
}

const noteTags = new Set(["B", "STRONG", "I", "EM", "U", "BR", "DIV", "P", "UL", "OL", "LI"]);
const noteDateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, weekday: "short"
});
const urlDateFormat = new Intl.DateTimeFormat("en-US", {
  month: "numeric", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit", hour12: true
});

function showNoteTimestamp(time, timestamp) {
  if (!timestamp) return;
  const date = new Date(timestamp);
  const parts = Object.fromEntries(noteDateFormat.formatToParts(date).map(({ type, value }) => [type, value]));
  const { month, day, year, hour, minute, dayPeriod, weekday } = parts;
  time.dateTime = timestamp;
  time.textContent = month + " " + day + " " + year + "  " + hour + ":" + minute + " " + dayPeriod.toLowerCase() + " " + weekday;
  time.hidden = false;
}

function cleanNote(markup) {
  const template = node("template", { innerHTML: markup });
  const output = node("div");
  function copy(source, target) {
    for (const child of source.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        target.append(child.textContent);
      } else if (noteTags.has(child.nodeName)) {
        const allowed = node(child.nodeName.toLowerCase());
        copy(child, allowed);
        target.append(allowed);
      } else if (child.nodeName === "SPAN") {
        copy(child, target);
      }
    }
  }
  copy(template.content, output);
  return output.innerHTML;
}

function addDocumentFlag(link, task) {
  const hasText = (text) => /[^\s\u200B]/.test(text || "");
  const hasContent = hasText(task.description) || Object.values(task.notes || {}).some((note) => {
    if (typeof note === "string") return hasText(note);
    if (!note?.html) return false;
    const template = node("template", { innerHTML: cleanNote(note.html) });
    return hasText(template.content.textContent);
  });
  if (!hasContent) return;
  const title = "Task has a description or notes";
  link.append(" ", label(node("span", { role: "img", title }, "📄"), title));
}

function noteField(id, value, path, caption) {
  const body = label(node("div", {
    id, className: "note-body", contentEditable: "true", role: "textbox", spellcheck: true
  }), caption);
  body.setAttribute("aria-multiline", "true");
  if (typeof value === "string") body.textContent = value;
  else body.innerHTML = cleanNote(value.html);
  const time = node("time", { className: "note-timestamp", hidden: true });
  let timestamp = Number.isFinite(Date.parse(value?.timestamp)) ? value.timestamp : null;
  showNoteTimestamp(time, timestamp);
  let savedHtml = body.innerHTML;
  let selectionRange;
  const save = () => {
    const html = cleanNote(body.innerHTML);
    if (html === savedHtml) return;
    savedHtml = html;
    if (!timestamp) {
      timestamp = new Date().toISOString();
      showNoteTimestamp(time, timestamp);
    }
    edit(path, { html, timestamp });
  };
  body.oninput = save;
  body.onblur = () => {
    const selection = window.getSelection();
    if (selection.rangeCount && body.contains(selection.anchorNode) && body.contains(selection.focusNode)) {
      selectionRange = selection.getRangeAt(0).cloneRange();
    }
  };
  body.onpaste = (event) => {
    event.preventDefault();
    document.execCommand("insertText", false, event.clipboardData.getData("text/plain"));
    save();
  };
  body.ondrop = (event) => event.preventDefault();
  const tools = [
    ["B", "Bold", "bold"], ["I", "Italic", "italic"], ["U", "Underline", "underline"],
    ["• List", "Bulleted list", "insertUnorderedList"], ["1. List", "Numbered list", "insertOrderedList"]
  ].map(([text, name, command]) => {
    const tool = label(button(text, () => {
      const selection = window.getSelection();
      if (!body.contains(selection.anchorNode)) {
        body.focus();
        if (selectionRange) {
          selection.removeAllRanges();
          selection.addRange(selectionRange);
        }
      }
      document.execCommand(command);
      save();
    }, "note-tool"), name);
    tool.title = name;
    tool.onmousedown = (event) => event.preventDefault();
    return tool;
  });
  return {
    body,
    panel: node("div", { className: "note-panel" }, time,
      label(node("div", { className: "note-tools", role: "group" }, ...tools), caption + " formatting"), body)
  };
}

function entries(item, path, field, singular) {
  const isUrl = field === "urls";
  const add = button("Add " + singular, () => {
    const id = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    edit([...path, field, id], isUrl ? { address: "", name: "", timestamp } : { html: "", timestamp });
    render();
    if (isUrl) document.getElementById("edit-url-" + id)?.click();
    else document.getElementById(id)?.focus();
  });
  const section = node("section");
  const records = Object.entries(item[field] || {});
  if (isUrl) {
    const gmailAddress = (value) => isGmailUrl(httpUrl(typeof value === "string" ? value : value.address));
    const sentTime = (value) => Date.parse(value.gmailPdf?.sentAt || "") || Number.MIN_SAFE_INTEGER;
    const emails = records.filter(([, value]) => gmailAddress(value))
      .sort(([, a], [, b]) => sentTime(b) - sentTime(a));
    let emailIndex = 0;
    for (const [index, [, value]] of records.entries()) {
      if (gmailAddress(value)) records[index] = emails[emailIndex++];
    }
  }
  records.forEach(([id, value], index) => {
    const entryPath = [...path, field, id];
    const url = isUrl && (typeof value === "string" ? { address: value, name: "" } : value);
    const note = !isUrl && noteField(id, value, entryPath, "Note " + (index + 1));
    const control = isUrl ? editor("input", url.address, [...entryPath, "address"], {
      id, type: "url", placeholder: "https://example.com"
    }) : note.body;
    const friendlyName = isUrl && editor("input", url.name, [...entryPath, "name"]);
    const remove = button("Remove", () => {
      const empty = isUrl ? !control.value && !friendlyName.value : !control.textContent.trim();
      if (empty || confirm("Remove this " + singular + "?")) {
        if (isUrl) gmailCaptures.delete(id);
        edit(entryPath, null);
        render();
      }
    });
    label(remove, "Remove " + singular + " " + (index + 1));
    const fields = node("div", { className: "entry-fields" },
      isUrl ? node("label", {}, "URL " + (index + 1), control) : note.panel);
    if (!isUrl) {
      section.append(node("div", { className: "entry" }, fields, remove));
      return;
    }

    fields.prepend(node("label", {}, "Friendly name", friendlyName));
    fields.hidden = true;
    const link = node("a", { target: "_blank", rel: "noopener noreferrer" });
    const pdfLink = node("a", {
      className: "email-pdf-link", target: "_blank", rel: "noopener", textContent: "PDF", hidden: true,
      onclick() {
        const data = pdfLink.getAttribute("href");
        if (!data?.startsWith("data:application/pdf;base64,")) return;
        const bytes = Uint8Array.from(atob(data.slice(data.indexOf(",") + 1)), (char) => char.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
        pdfLink.href = url;
        setTimeout(() => {
          URL.revokeObjectURL(url);
          if (pdfLink.href === url) pdfLink.href = data;
        }, 60000);
      }
    });
    label(pdfLink, "Open email PDF");
    const pdfStatus = node("small", { role: "status", hidden: true });
    const retryPdf = button("Save PDF", () => savePdf());
    const query = label(node("input", { type: "search", required: true, placeholder: "Subject or sender" }), "Search Gmail");
    const search = node("button", { type: "submit" }, "Find email");
    const results = node("div", { className: "gmail-search-results" });
    const searchHint = node("small");
    const time = node("time", { className: "url-timestamp", hidden: true });
    const searchForm = node("form", { className: "gmail-search", hidden: true },
      searchHint,
      node("div", { className: "entry-links" }, query, search), results);
    const pdfControls = node("div", { className: "gmail-pdf-status", hidden: true }, pdfStatus, retryPdf, searchForm);
    const currentEntry = () => entryPath.reduce((parent, key) => parent?.[key], workspace);
    let searchAddress;
    searchForm.onsubmit = async (event) => {
      event.preventDefault();
      const term = query.value.trim();
      if (!term) return;
      const address = searchAddress;
      search.disabled = true;
      results.textContent = "Searching Gmail…";
      try {
        const { messages, hasMore } = await searchGmailMessages(term);
        if (searchAddress !== address || searchForm.hidden) return;
        results.replaceChildren(...messages.map(({ id, subject, from, date }) => button(
          [subject, from, date].filter(Boolean).join(" • "), () => savePdf(id))));
        if (!messages.length || hasMore) results.append(node("small", {}, messages.length
          ? "Showing the first 10 results. Refine your search if needed." : "No matching emails."));
      } catch (error) {
        if (searchAddress === address) results.textContent = error.message || "Could not search Gmail.";
      } finally {
        search.disabled = false;
      }
    };
    const updateLink = () => {
      const href = httpUrl(control.value);
      link.textContent = friendlyName.value.trim() || control.value.trim() || "Untitled URL";
      if (href) link.href = href;
      else link.removeAttribute("href");
      const current = currentEntry();
      const pdf = current?.gmailPdf;
      const saved = pdf?.address === href && typeof pdf.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(pdf.data);
      pdfLink.hidden = !fields.hidden || !saved;
      if (saved) pdfLink.href = "data:application/pdf;base64," + pdf.data;
      else pdfLink.removeAttribute("href");
      const capture = gmailCaptures.get(id);
      const status = capture?.address === href ? capture.message : "";
      pdfStatus.textContent = status || "";
      pdfStatus.hidden = !status;
      const gmail = isGmailUrl(href);
      const timestamp = gmail ? (saved ? pdf.sentAt : null) : current?.timestamp;
      time.hidden = !fields.hidden || !Number.isFinite(Date.parse(timestamp));
      if (!time.hidden) {
        const parts = Object.fromEntries(urlDateFormat.formatToParts(new Date(timestamp)).map(({ type, value }) => [type, value]));
        const { month, day, weekday, hour, minute, dayPeriod } = parts;
        time.dateTime = timestamp;
        time.textContent = `${month}-${day} ${weekday} ${hour}:${minute} ${dayPeriod.toLowerCase()}`;
      }
      const searching = gmail && (!canCaptureGmailUrl(href) || (capture?.address === href && capture.search));
      if (searchAddress && (!searching || searchAddress !== href)) results.replaceChildren();
      searchAddress = searching ? href : undefined;
      retryPdf.hidden = searching || Boolean(status && capture.pending);
      searchForm.hidden = !searching || Boolean(status && capture.pending);
      retryPdf.textContent = saved ? "Get email date" : "Save PDF";
      searchHint.textContent = saved ? "Choose the email to get its date." : "Choose the email to save as a PDF.";
      pdfControls.hidden = !fields.hidden || !gmail || (saved && Object.hasOwn(pdf, "sentAt"));
    };
    async function savePdf(messageId) {
      const address = httpUrl(control.value);
      const existing = gmailCaptures.get(id);
      const pdf = currentEntry()?.gmailPdf;
      const dateOnly = pdf?.address === address;
      if (!isGmailUrl(address) || (!messageId && !canCaptureGmailUrl(address)) || (dateOnly && Object.hasOwn(pdf, "sentAt")) ||
          (existing?.address === address && existing.pending)) return;
      const owner = userId;
      const capture = { address, pending: true, message: dateOnly ? "Getting email date…" : "Saving email PDF…" };
      capture.search = Boolean(existing?.address === address && existing.search);
      gmailCaptures.set(id, capture);
      updateLink();
      let saved = false;
      try {
        const result = await captureGmailPdf(address, messageId, { dateOnly });
        const current = currentEntry();
        if (gmailCaptures.get(id) === capture && owner === userId && current && httpUrl(current.address) === address) {
          if (result) {
            const data = dateOnly ? current.gmailPdf?.data : result.data;
            if (data) {
              edit([...entryPath, "gmailPdf"], { address, data, sentAt: result.sentAt });
              saved = true;
            }
          }
          else {
            capture.search = true;
            capture.message = "Gmail couldn’t open this message by its link.";
            capture.pending = false;
          }
        }
      } catch (error) {
        capture.message = error.message || "Could not save the email PDF.";
        capture.pending = false;
      } finally {
        if (gmailCaptures.get(id) === capture && capture.pending) gmailCaptures.delete(id);
        if (link.isConnected) updateLink();
        if (saved || !link.isConnected) refreshWorkspaceView();
      }
    }
    const editButton = button("Edit", () => {
      fields.hidden = !fields.hidden;
      link.hidden = !fields.hidden;
      editButton.textContent = fields.hidden ? "Edit" : "Done";
      updateLink();
      if (fields.hidden) {
        const current = currentEntry();
        if (current && (typeof current === "string" ? current : current.address) !== control.value) {
          edit([...entryPath, "address"], control.value);
        }
        editButton.focus();
        savePdf();
        if (needsRender) refreshWorkspaceView();
      }
      else friendlyName.focus();
    });
    editButton.id = "edit-url-" + id;
    fields.onkeydown = (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      editButton.click();
    };
    updateLink();
    const actions = node("div", { className: "entry-actions" }, editButton, remove);
    section.append(node("div", { className: "entry url-entry" }, node("div", {},
      node("div", { className: "entry-links" }, link, pdfLink), pdfControls, fields), time, actions));
  });
  return { section, add };
}

function deleteProject(id) {
  if (!Object.hasOwn(workspace.projects, id) || !confirm("Delete this project and all its tasks, notes, and URLs?")) return false;
  edit(["projects", id], null);
  return true;
}

function detail(item, path, prefix) {
  const project = path.length === 2;
  const field = project ? "title" : "name";
  const namePath = [...path, field];
  const caption = project ? "Project name" : "Task name";
  const name = label(editor("input", item[field], namePath, {
    className: "detail-title", placeholder: caption, maxLength: project ? 100 : 180,
    ...(!project && { oninput: null }),
    onchange(event) {
      const input = event.currentTarget;
      const trimmed = input.value.trim() || (project ? "" : item.name);
      if (!project || trimmed !== input.value) edit(namePath, trimmed);
      input.value = trimmed;
    }
  }), caption);
  const archive = node("input", {
    type: "checkbox", checked: Boolean(item.archived),
    onchange(event) { edit([...path, "archived"], event.currentTarget.checked); }
  });
  const description = editor("textarea", item.description || "", [...path, "description"], { rows: 2 });
  const notes = entries(item, path, "notes", "note");
  const urls = entries(item, path, "urls", "URL");
  const heading = node("h2", {}, name);
  const header = node("div", { className: "detail-header" },
    heading, node("div", { className: "detail-add" }, notes.add, urls.add));
  const page = node("article", { className: "detail" },
    node("a", { href: "#" + prefix + "projects/" + path[1] }, prefix ? "← Archived" : "← Projects"),
    header,
    node("label", { className: "archive-control" }, archive, "Archive"),
    node("label", {}, "Description", description),
    notes.section,
    urls.section
  );
  if (!project || Object.hasOwn(workspace.projects, path[1])) {
    const deleteButton = button(project ? "Delete project" : "Delete task", () => {
      if (project) {
        if (deleteProject(path[1])) location.hash = prefix;
      } else if (confirm("Delete this task?")) {
        edit(path, null);
        location.hash = prefix + "projects/" + path[1];
      }
    }, "secondary danger");
    header.append(deleteButton);
  }
  return page;
}

function enableGanttDrag(track, bar, { axis, task, changeDue, projectId, countdown }) {
  const originalOffset = bar.style.getPropertyValue("--task-offset");
  let press;
  let drag;
  let ignoreClickUntil = 0;

  function begin(x, y) {
    drag = { x, y, scroller: track.closest(".gantt-scroll") };
    track.dataset.ganttDragging = "";
  }

  function preview(x) {
    const visible = drag.scroller.getBoundingClientRect();
    const frozenWidth = track.previousElementSibling.getBoundingClientRect().width;
    const position = Math.min(visible.right - 1, Math.max(visible.left + frozenWidth, x));
    const index = Math.max(0, Math.min(axis.days - 1, axis.indexAt(track, position)));
    drag.date = axis.dateAt(index);
    bar.style.setProperty("--task-offset", axis.offsetAt(index));
    countdown.show(projectId, drag.date, x, drag.y);
  }

  function edgeScroll() {
    if (!drag || !track.isConnected) {
      finish(false);
      return;
    }
    const { left, right } = drag.scroller.getBoundingClientRect();
    const labelWidth = track.previousElementSibling.getBoundingClientRect().width;
    const direction = drag.x >= right - 22 ? 1 : drag.x <= left + labelWidth + 22 ? -1 : 0;
    if (direction && axis.scroll(drag.scroller, direction * 8)) preview(drag.x);
    drag.frame = requestAnimationFrame(edgeScroll);
  }

  function move(x, y) {
    drag.x = x;
    drag.y = y;
    preview(x);
    if (!drag.frame) drag.frame = requestAnimationFrame(edgeScroll);
  }

  function finish(drop) {
    if (!drag) return;
    const { date, frame } = drag;
    drag = undefined;
    cancelAnimationFrame(frame);
    delete track.dataset.ganttDragging;
    countdown.hide();
    ignoreClickUntil = performance.now() + 350;
    const due = drop && date !== undefined ? new Date(date).toISOString().slice(0, 10) : task.due;
    if (due !== task.due) {
      setTimeout(() => changeDue(due), 0);
    } else {
      bar.style.setProperty("--task-offset", originalOffset);
      if (needsRender) render();
    }
  }

  track.addEventListener("click", (event) => {
    if (performance.now() >= ignoreClickUntil) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  bar.onpointerdown = (event) => {
    if (event.button !== 0 || event.pointerType === "touch") return;
    press = { x: event.clientX, id: event.pointerId };
    bar.setPointerCapture(event.pointerId);
  };
  bar.onpointermove = (event) => {
    if (press?.id !== event.pointerId) return;
    if (!drag && Math.abs(event.clientX - press.x) < 5) return;
    if (!drag) begin(press.x, event.clientY);
    move(event.clientX, event.clientY);
  };
  bar.onpointerup = (event) => {
    if (press?.id !== event.pointerId) return;
    press = undefined;
    finish(true);
  };
  bar.onlostpointercapture = (event) => {
    if (press?.id !== event.pointerId) return;
    press = undefined;
    finish(false);
  };
  if (touchLayout.matches) {
    enableTouchDrag(bar, {
      arm: ({ x, y }) => begin(x, y),
      move: ({ clientX, clientY }) => move(clientX, clientY),
      finish
    });
  }
}

function ganttDaysThatFit(taskWidth) {
  const layout = getComputedStyle(document.documentElement);
  const dayWidth = parseFloat(layout.getPropertyValue("--gantt-day-width"));
  const padding = parseFloat(layout.getPropertyValue("--gantt-side-padding"));
  const available = document.documentElement.clientWidth - 2 * padding - taskWidth - 2;
  return Math.max(7, Math.floor(available / dayWidth));
}

function ganttTaskWidth(timeline) {
  let widest = 64;
  for (const cell of timeline.querySelectorAll(".gantt-task")) {
    const style = getComputedStyle(cell);
    const [name, ...counts] = cell.children;
    const countWidth = counts.reduce((width, count) => width + count.getBoundingClientRect().width, 0);
    const inset = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) +
      parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
    const total = name.scrollWidth + countWidth + inset + counts.length * parseFloat(style.columnGap);
    widest = Math.max(widest, Math.ceil(total) + 1);
  }
  const layout = getComputedStyle(document.documentElement);
  const dayWidth = parseFloat(layout.getPropertyValue("--gantt-day-width"));
  const padding = parseFloat(layout.getPropertyValue("--gantt-side-padding"));
  const limit = Math.max(64, document.documentElement.clientWidth - 2 * padding - 3 * dayWidth - 2);
  return Math.min(widest, limit);
}

function enableGanttTaskDrag(timeline, rows, { all, axis, countdown }) {
  const dateMarker = node("div", { className: "gantt-drop-column", hidden: true, ariaHidden: "true" });
  timeline.append(dateMarker);
  let source;
  let target;
  let point;
  let scrollFrame;

  function clearTarget() {
    if (target?.row) delete target.row.dataset.ganttDrop;
    if (target?.header) delete target.header.dataset.ganttDateDrop;
    dateMarker.hidden = true;
    target = undefined;
  }

  function mark(element, x, y) {
    clearTarget();
    const track = element?.closest(".gantt-track, .gantt-ticks");
    if (track) {
      const dateIndex = axis.indexAt(track, x);
      const header = axis.headers[dateIndex];
      if (!header) {
        countdown.hide();
        return false;
      }
      header.dataset.ganttDateDrop = "";
      dateMarker.style.setProperty("--drop-column", dateIndex);
      dateMarker.hidden = false;
      target = { date: axis.dateAt(dateIndex), header };
      countdown.show(source.id, target.date, x, y);
      return true;
    }
    countdown.hide();
    const row = element?.closest(".gantt-task")?.closest(".gantt-row");
    const task = rows.get(row);
    if (!source.due || !task || row === source.row || task.due !== source.due) return false;
    const bounds = row.getBoundingClientRect();
    const after = y >= bounds.top + bounds.height / 2;
    row.dataset.ganttDrop = after ? "after" : "before";
    target = { ...task, row, after };
    return true;
  }

  function edgeScroll() {
    if (!timeline.isConnected || !source || !point) {
      finish(false);
      return;
    }
    const scroller = timeline.parentElement;
    const { left, right, top, bottom } = scroller.getBoundingClientRect();
    const axisStart = timeline.querySelector(".gantt-header > :first-child").getBoundingClientRect().right;
    const x = point.x >= right - 22 ? 8 : point.x >= axisStart && point.x <= axisStart + 22 ? -8 : 0;
    const y = point.y >= bottom - 22 ? 6 : point.y <= top + 22 ? -6 : 0;
    const horizontal = x && axis.scroll(scroller, x);
    const { scrollTop } = scroller;
    if (y) scroller.scrollTop += y;
    if (horizontal || scroller.scrollTop !== scrollTop) {
      mark(document.elementFromPoint(point.x, point.y), point.x, point.y);
    }
    scrollFrame = requestAnimationFrame(edgeScroll);
  }

  function hover(element, x, y) {
    point = { x, y };
    if (!scrollFrame) scrollFrame = requestAnimationFrame(edgeScroll);
    return mark(element, x, y);
  }

  function begin(row, task) {
    source = { ...task, row };
    row.dataset.ganttRowDragging = "";
  }

  function finish(drop) {
    if (!source) return;
    let changed = false;
    if (drop && target?.date !== undefined) {
      const task = workspace.projects[source.id]?.tasks[source.taskId];
      const date = new Date(target.date).toISOString().slice(0, 10);
      if (task && task.due !== date) {
        edit(["projects", source.id, "tasks", source.taskId, "due"], date);
        changed = true;
      }
    } else if (drop && target?.row) {
      const move = { from: source.id, taskId: source.taskId, to: target.id, anchor: target.taskId, after: target.after };
      saveOperation(all ? { ganttMove: move } : { move });
      changed = true;
    }
    delete source.row.dataset.ganttRowDragging;
    source = undefined;
    cancelAnimationFrame(scrollFrame);
    scrollFrame = undefined;
    point = undefined;
    clearTarget();
    countdown.hide();
    if (changed || needsRender) render();
  }

  timeline.ondragover = (event) => {
    if (!source || !hover(event.target, event.clientX, event.clientY)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  };
  timeline.ondragleave = (event) => {
    if (timeline.contains(event.relatedTarget)) return;
    const bounds = timeline.parentElement.getBoundingClientRect();
    if (event.clientX >= bounds.left && event.clientX < bounds.right &&
      event.clientY >= bounds.top && event.clientY < bounds.bottom) return;
    clearTarget();
    countdown.hide();
    cancelAnimationFrame(scrollFrame);
    scrollFrame = undefined;
  };
  timeline.ondrop = (event) => {
    if (!source || !mark(event.target, event.clientX, event.clientY)) return;
    event.preventDefault();
    finish(true);
  };
  for (const [row, task] of rows) {
    const name = row.querySelector(".gantt-task");
    name.classList.add("gantt-reorderable");
    name.draggable = !touchLayout.matches;
    name.ondragstart = (event) => {
      begin(row, task);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", name.textContent);
    };
    name.ondragend = () => finish(false);
    if (touchLayout.matches) {
      enableTouchDrag(name, {
        arm: () => begin(row, task),
        move: ({ clientX, clientY }) => hover(document.elementFromPoint(clientX, clientY), clientX, clientY),
        finish
      });
    }
  }
}

function gantt(projects, all, returnProjectId, prefix) {
  const day = 86400000;
  const tasks = ganttTasks(workspace, projects, all);
  const chart = node("article", { className: "gantt-view" },
    node("a", { href: "#" + prefix + (returnProjectId ? "projects/" + returnProjectId : "") }, prefix ? "← Archived" : "← Projects"),
    node("div", { className: "gantt-heading" },
      node("h2", {}, all ? "Gantt All" : "Gantt · " + (projects[0][1].title || "Untitled project")),
      node("a", { className: "dayflow-button", href: "https://esemmelman.github.io/DayFlow/",
        target: "_blank", rel: "noopener noreferrer" }, "Dayflow")));
  const dated = tasks.filter((row) => Number.isFinite(row.dueDay));
  const latestByProject = new Map();
  for (const { id, dueDay } of dated) {
    latestByProject.set(id, Math.max(latestByProject.get(id) ?? -Infinity, dueDay));
  }
  const first = dated.length ? dated.reduce((min, row) => Math.min(min, row.dueDay), Infinity) - 3 * day : Date.parse(today());
  const last = dated.length ? dated.reduce((max, row) => Math.max(max, row.dueDay), first) + 7 * day : first;
  const preview = node("output", { className: "gantt-drag-days", hidden: true, ariaLabel: "Days until the project's latest due date" });
  chart.append(preview);
  const countdown = {
    show(projectId, date, x, y) {
      const latest = latestByProject.get(projectId);
      if (latest === undefined) {
        preview.hidden = true;
        return;
      }
      const count = String((latest - date) / day);
      if (preview.value !== count) preview.value = count;
      preview.hidden = false;
      preview.style.left = Math.max(4, Math.min(x + 12, document.documentElement.clientWidth - preview.offsetWidth - 4)) + "px";
      preview.style.top = Math.max(4, y - preview.offsetHeight - 8) + "px";
    },
    hide() {
      preview.hidden = true;
    }
  };
  const scheduledDays = (last - first) / day + 1;
  const monthFormat = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
  const ticks = node("div", { className: "gantt-ticks" });
  const timeline = node("div", { className: "gantt-timeline" },
    node("div", { className: "gantt-row gantt-header" }, node("span", {}, "Task"), ticks));
  const axis = {
    first, days: scheduledDays, headers: [],
    dateAt(index) {
      return this.first + index * day;
    },
    offsetAt(index) {
      return (this.dateAt(index) - first) / day;
    },
    indexAt(track, x) {
      const bounds = track.getBoundingClientRect();
      return Math.floor((x - bounds.left) / (bounds.width / this.days));
    },
    scroll(scroller, step) {
      const before = scroller.scrollLeft;
      const atEdge = step < 0 ? before <= 1 : before + scroller.clientWidth >= scroller.scrollWidth - 1;
      if (atEdge) {
        const addedDays = 28;
        const dayWidth = this.headers[0].getBoundingClientRect().width;
        this.days += addedDays;
        if (step < 0) this.first -= addedDays * day;
        drawDates();
        if (step < 0) scroller.scrollLeft = before + addedDays * dayWidth;
      }
      scroller.scrollLeft += step;
      return atEdge || scroller.scrollLeft !== before;
    }
  };
  function drawDates() {
    const cells = document.createDocumentFragment();
    axis.headers = [];
    for (let index = 0; index < axis.days; index++) {
      const date = new Date(axis.dateAt(index));
      const caption = formattedDate(date);
      const weekDay = date.getUTCDay();
      if (!index || date.getUTCDate() === 1) {
        const nextMonth = new Date(date);
        nextMonth.setUTCMonth(date.getUTCMonth() + 1, 1);
        const count = Math.min(axis.days - index, (nextMonth - date) / day);
        const band = node("div", { className: "gantt-month" }, node("span", {}, monthFormat.format(date)));
        band.style.gridColumn = (index + 1) + " / span " + count;
        cells.append(band);
      }
      const header = label(node("div", {
        className: "gantt-date" + (weekDay === 0 || weekDay === 6 ? " weekend" : ""), title: caption, role: "group"
      }, node("span", {}, String(date.getUTCDate())), node("span", {}, "SMTWTFS"[weekDay])), caption);
      header.style.gridColumn = String(index + 1);
      cells.append(header);
      axis.headers.push(header);
    }
    timeline.dataset.ganttFirst = axis.first;
    timeline.style.setProperty("--gantt-days", axis.days);
    timeline.style.setProperty("--gantt-origin-shift", (first - axis.first) / day);
    timeline.style.setProperty("--weekend-phase", (new Date(axis.first).getUTCDay() + 1) % 7);
    ticks.replaceChildren(cells);
  }
  if (!tasks.length) timeline.append(node("p", { className: "gantt-empty" }, "No tasks"));
  const dragRows = new Map();
  for (const { id, taskId, task, projectName, dueDay } of tasks) {
    const cell = node("div", { className: "gantt-track", title: "Change due date for " + task.name });
    const changeDue = (value) => {
      edit(["projects", id, "tasks", taskId, "due"], value);
      render();
    };
    const offset = Number.isFinite(dueDay) ? (dueDay - first) / day : 0;
    if (Number.isFinite(dueDay)) {
      const summary = (task.complete ? "Complete" : "Incomplete") + " · " + formattedDate(dueDay);
      const bar = label(node("span", { className: task.complete ? "gantt-bar done" : "gantt-bar", title: summary, role: "img" }), summary);
      bar.style.setProperty("--task-offset", offset);
      cell.append(bar);
      enableGanttDrag(cell, bar, { axis, task, changeDue, projectId: id, countdown });
    } else {
      cell.append(node("span", { className: "gantt-empty" }, "No dates"));
    }
    const due = calendarInput(task.due || "", "Due date for " + task.name, changeDue);
    const dueCell = node("div", { className: "gantt-due" }, due);
    dueCell.style.setProperty("--due-offset", offset);
    cell.append(dueCell);
    cell.onclick = (event) => {
      if (event.target === due) return;
      const index = axis.indexAt(cell, event.clientX);
      if (index >= 0 && index < axis.days) dueCell.style.setProperty("--due-offset", axis.offsetAt(index));
      due.click();
    };
    const projectText = all ? " (" + projectName + ")" : "";
    const href = "#" + prefix + "task/" + id + "/" + taskId;
    const name = touchLayout.matches ? button(task.name, () => { location.hash = href; }, "gantt-task-edit")
      : node("a", { href, draggable: false }, task.name);
    addDocumentFlag(name, task);
    const taskLabel = node("div", { className: "gantt-task" },
      node("span", { className: "gantt-task-name", title: task.name + projectText }, name, projectText),
      node("span", { className: "gantt-days-left" }, " " + (taskDaysLeft(task) ?? "—")));
    if (Number.isFinite(dueDay)) {
      const gap = (latestByProject.get(id) - dueDay) / day;
      taskLabel.append(label(node("span", {
        className: "gantt-project-gap", role: "img",
        title: "Days from this task's due date to the project's latest due date"
      }, String(gap)), "Project due-date gap: " + gap + " days"));
    }
    const row = node("div", { className: "gantt-row" }, taskLabel, cell);
    timeline.append(row);
    dragRows.set(row, { id, taskId, due: task.due });
  }
  if (!prefix) enableGanttTaskDrag(timeline, dragRows, { all, axis, countdown });
  chart.append(label(node("div", { className: "gantt-scroll", tabIndex: 0, role: "region" }, timeline), "Gantt timeline"));
  return {
    chart,
    fit() {
      ganttViewportWidth = document.documentElement.clientWidth;
      const width = ganttTaskWidth(timeline);
      timeline.style.setProperty("--gantt-task-width", width + "px");
      axis.days = Math.max(ganttDaysThatFit(width), scheduledDays);
      drawDates();
    }
  };
}

let selectedBookmark = "";

async function openBookmark(url) {
  let target;
  if (window.screen.isExtended && window.getScreenDetails) {
    try {
      const { screens, currentScreen } = await window.getScreenDetails();
      target = screens.find((screen) => screen !== currentScreen && !screen.isPrimary)
        || screens.find((screen) => screen !== currentScreen);
    } catch {
      // Screen access is optional. Keep the normal tab behavior when denied.
    }
  }
  const features = target
    ? ["popup", "left=" + target.availLeft, "top=" + target.availTop,
      "width=" + target.availWidth, "height=" + target.availHeight]
    : [];
  const launch = () => window.open(url, "_blank", ["noopener", "noreferrer", ...features].join(","));
  // A long permission prompt can outlast the browser's click activation.
  if (navigator.userActivation?.isActive === false && window.screen.isExtended) {
    const dialog = node("dialog", {}, node("p", {}, "Continue to " + new URL(url).hostname + "?"),
      node("div", { className: "actions" }, button("Continue", () => {
        dialog.close();
        launch();
      }, "primary"), button("Cancel", () => dialog.close())));
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
    return;
  }
  launch();
}

function bookmarkList() {
  const links = Object.entries(workspace.bookmarks || {})
    .sort(([, a], [, b]) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const list = label(node("select", { size: 8 },
    ...links.map(([id, link]) => node("option", { value: id, title: link.address }, link.name))), "Saved links");
  list.value = selectedBookmark;
  const current = () => workspace.bookmarks?.[list.value];
  const open = () => {
    const url = httpUrl(current()?.address);
    if (url) openBookmark(url);
  };
  const name = node("input", { required: true, maxLength: 100 });
  const address = node("input", { required: true, inputMode: "url", placeholder: "https://example.com" });
  for (const input of [name, address]) input.oninput = () => input.setCustomValidity("");
  const heading = node("h2", { id: "bookmark-heading" });
  let editingId;
  const dialog = node("dialog", { className: "bookmark-editor" }, node("form", {
    onsubmit(event) {
      event.preventDefault();
      const title = name.value.trim();
      const raw = address.value.trim();
      const url = httpUrl(/^[a-z][\w+.-]*:/i.test(raw) ? raw : "https://" + raw);
      if (!title || !url) {
        const input = !title ? name : address;
        input.setCustomValidity(!title ? "Enter a friendly name." : "Enter an HTTP or HTTPS URL.");
        input.reportValidity();
        return;
      }
      selectedBookmark = editingId || crypto.randomUUID();
      edit(["bookmarks", selectedBookmark], { name: title, address: url });
      dialog.close();
      render();
    }
  }, heading, node("label", {}, "Friendly name", name), node("label", {}, "URL", address),
  node("div", { className: "actions" }, node("button", { type: "submit" }, "Save"),
    button("Cancel", () => dialog.close()))));
  dialog.setAttribute("aria-labelledby", heading.id);
  function showEditor(id) {
    editingId = id;
    const link = workspace.bookmarks?.[id];
    heading.textContent = link ? "Edit link" : "Add link";
    name.value = link?.name || "";
    address.value = link?.address || "";
    for (const input of [name, address]) input.setCustomValidity("");
    dialog.showModal();
    name.focus();
  }
  const action = (text, handler) => label(button(text, handler, "project-list-action"), text + " link");
  const add = action("Add", () => showEditor());
  const change = action("Edit", () => showEditor(list.value));
  const remove = action("Delete", () => {
    if (!current() || !confirm('Delete link "' + current().name + '"?')) return;
    edit(["bookmarks", list.value], null);
    selectedBookmark = "";
    render();
  });
  remove.classList.add("danger");
  list.onchange = () => {
    selectedBookmark = list.value;
    change.disabled = remove.disabled = !current();
  };
  list.onchange();
  list.onclick = (event) => {
    if (event.target.tagName === "OPTION" && event.detail <= 1) open();
  };
  list.onkeydown = (event) => {
    if (event.key === "Enter") { event.preventDefault(); open(); }
  };
  return node("aside", { className: "project-list bookmarks", ariaLabel: "Saved links" },
    node("div", { className: "actions project-list-toolbar" }, add, change, remove),
    list, dialog);
}

function projectList(projects, prefix, selectedId, showList) {
  const nameOf = (project) => project.title.trim() || "Untitled project";
  const sorted = projects.filter(([, project]) => !isBlankProject(project))
    .sort(([, a], [, b]) => nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: "base" }));
  const selected = sorted.find(([id]) => id === selectedId);
  const board = node("div", { className: android ? "project-board android-project-board" : "project-board" });
  const listName = prefix ? "Archived projects" : "Projects";
  if (android && selected && !showList) {
    board.append(node("a", {
      className: "project-list-action android-project-back", href: "#" + prefix + "projects/" + selectedId + "/list"
    }, "← " + listName), projectCard(selectedId, selected[1], prefix));
    return board;
  }

  const editProject = label(button("Edit", () => {
    location.hash = prefix + "project/" + selectedId;
  }, "project-list-action"), "Edit project");
  const remove = label(button("Delete", () => {
    if (deleteProject(selectedId)) location.hash = prefix;
  }, "project-list-action danger"), "Delete project");
  editProject.disabled = remove.disabled = !selected;
  const archiveLink = node("a", { className: "project-list-action", href: prefix ? "#" : "#archive" },
    prefix ? "Active projects" : "Archive");
  const actions = node("div", { className: "actions project-list-toolbar" }, editProject, remove, archiveLink);
  const panel = node("div", { className: "project-list" }, actions);
  if (!prefix) {
    const name = label(node("input", {
      placeholder: "Project name", maxLength: 100, required: true
    }), "New project name");
    const create = node("form", {
      id: "create-project", className: "actions project-list-actions", hidden: true,
      onsubmit(event) {
        event.preventDefault();
        const title = name.value.trim();
        if (!title) { name.focus(); return; }
        const id = "project-" + crypto.randomUUID();
        edit(["projects", id], { ...blankProject(), title });
        location.hash = "projects/" + id;
      }
    }, name, node("button", { type: "submit" }, "Create"));
    const addProject = label(button("Add", () => {
      create.hidden = !create.hidden;
      addProject.setAttribute("aria-expanded", String(!create.hidden));
      if (!create.hidden) name.focus();
    }, "project-list-action"), "Add project");
    addProject.setAttribute("aria-controls", create.id);
    addProject.setAttribute("aria-expanded", "false");
    actions.prepend(addProject);
    panel.append(create);
  }
  if (!sorted.length) {
    panel.append(node("p", { className: "project-list-empty" },
      prefix ? "No archived projects or tasks." : "No projects yet."));
  } else if (android) {
    const list = label(node("ul", { className: "android-project-list" }, ...sorted.map(([id, project]) => {
      const link = node("a", { href: "#" + prefix + "projects/" + id }, nameOf(project));
      if (id === selectedId) link.setAttribute("aria-current", "true");
      return node("li", {}, link);
    })), listName);
    panel.append(list);
  } else {
    const list = label(node("select", {
      id: "project-list", size: 8,
      onchange() { location.hash = prefix + "projects/" + list.value; }
    }, ...sorted.map(([id, project]) => node("option", { value: id }, nameOf(project)))), listName);
    list.value = selected?.[0] || "";
    panel.append(list);
  }
  board.append(panel);
  if (!android && selected) board.append(projectCard(selectedId, selected[1], prefix));
  board.append(bookmarkList());
  return board;
}

function render() {
  needsRender = false;
  const previousList = $("project-list");
  const listFocused = previousList && previousList === document.activeElement;
  const previousGantt = $("view").querySelector(".gantt-scroll");
  const ganttTop = previousGantt?.scrollTop || 0;
  const dayWidth = previousGantt?.querySelector(".gantt-date").getBoundingClientRect().width;
  const visibleDay = dayWidth
    ? Number(previousGantt.firstElementChild.dataset.ganttFirst) + previousGantt.scrollLeft / dayWidth * 86400000
    : null;
  const parts = location.hash.slice(1).split("/");
  const archive = parts[0] === "archive";
  const prefix = archive ? "archive/" : "";
  const [route, projectId, taskId] = archive ? parts.slice(1) : parts;
  const project = Object.hasOwn(workspace.projects, projectId) && workspace.projects[projectId];
  const task = project && Object.hasOwn(project.tasks, taskId) && project.tasks[taskId];
  const projects = projectEntries(workspace, archive);
  const chartProject = projects.find(([id]) => id === taskId);
  const editableProject = route === "project" && (project || projects.find(([id]) => id === projectId)?.[1]);
  let view;
  let fitGantt;
  if (route === "task" && task) {
    view = detail(task, ["projects", projectId, "tasks", taskId], prefix);
  } else if (editableProject) {
    view = detail(editableProject, ["projects", projectId], prefix);
  } else if (route === "gantt" && projectId === "all") {
    ({ chart: view, fit: fitGantt } = gantt(archive ? projects : projects.filter(([, item]) => !isBlankProject(item)), true, chartProject?.[0], prefix));
  } else if (route === "gantt" && projectId === "project" && chartProject) {
    ({ chart: view, fit: fitGantt } = gantt([chartProject], false, chartProject[0], prefix));
  } else {
    view = projectList(projects, prefix, route === "projects" ? projectId : undefined, taskId === "list");
  }
  $("view").replaceChildren(view);
  fitGantt?.();
  const list = $("project-list");
  if (list && previousList?.value === list.value) list.scrollTop = previousList.scrollTop;
  if (listFocused) list?.focus({ preventScroll: true });
  const chart = view.querySelector(".gantt-scroll");
  if (chart && visibleDay !== null) {
    const newFirst = Number(chart.firstElementChild.dataset.ganttFirst);
    const newDayWidth = chart.querySelector(".gantt-date").getBoundingClientRect().width;
    chart.scrollTo((visibleDay - newFirst) / 86400000 * newDayWidth, ganttTop);
  }
}

function showSyncControls() {
  $("credentials").hidden = Boolean(userId);
  $("connect-button").hidden = Boolean(userId);
  $("disconnect").hidden = !userId;
  $("disconnect").disabled = syncing;
  $("export-pending").hidden = !pending.length;
  const syncLink = $("sync-prompt");
  const localChanges = !userId && pending.length > 0;
  $("storage-status").hidden = !storageProblem;
  syncLink.hidden = !storageProblem && (!sessionReady || (Boolean(userId) && !syncProblem));
  syncLink.textContent = storageProblem ? "Check offline storage" : userId ? "Check project sync" :
    localChanges ? "Sign in to sync your edits" : "Sign in to load your projects";
}

function editingView(element) {
  const view = $("view");
  return Boolean(view.querySelector(".url-entry .entry-fields:not([hidden]), .bookmark-editor[open]") ||
    (view.contains(element) && (element.matches("input, textarea") || element.closest(".note-panel"))));
}

function refreshWorkspaceView() {
  const active = document.activeElement;
  if ($("view").querySelector("[data-task-dragging], [data-gantt-dragging], [data-gantt-row-dragging]")) {
    needsRender = true;
  } else if (active.matches(".new-task")) {
    const { id, selectionStart, selectionEnd } = active;
    render();
    const input = $(id);
    if (input) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(selectionStart, selectionEnd);
    }
  } else if (editingView(active)) {
    needsRender = true;
  } else {
    render();
  }
}

function queueSync() {
  if (!userId || syncTimer !== undefined) return;
  syncTimer = setTimeout(() => {
    syncTimer = undefined;
    sync();
  }, 80);
}

function watchWorkspace() {
  const previous = workspaceChannel;
  workspaceChannel = undefined;
  realtimeReady = false;
  if (previous) cloud.removeChannel(previous);
  lastRevision = 0;
  if (!userId) return;
  const owner = userId;
  const channel = cloud.channel("pm04-workspace-" + owner).on("postgres_changes", {
    event: "UPDATE", schema: "public", table: "pm04_workspaces", filter: "user_id=eq." + owner
  }, ({ new: row }) => {
    if (workspaceChannel === channel && Number(row.revision) > lastRevision) queueSync();
  });
  workspaceChannel = channel;
  channel.subscribe((status) => {
    if (workspaceChannel !== channel) return;
    realtimeReady = status === "SUBSCRIBED";
    if (realtimeReady) queueSync();
  });
}

async function sync() {
  if (!userId) return false;
  if (syncing) {
    syncAgain = true;
    return false;
  }
  const owner = userId;
  syncing = true;
  lastSyncAttempt = Date.now();
  showSyncControls();
  $("status").textContent = "Syncing…";
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: row, error } = await cloud.from("pm04_workspaces")
        .select("content,revision").eq("user_id", owner).maybeSingle();
      if (error) throw error;
      if (!row) throw new Error("This account has no pm04 workspace. Sign in with your PM03 account.");
      const remote = row.content;
      let revision = row.revision;
      const batch = pending.slice();
      const recovered = new Set(remote.recoveredChanges || []);
      const changes = batch.filter((operation) => !recovered.has(operation.recoveryId));
      for (const operation of changes) apply(remote, operation);
      if (changes.length) {
        const { data: savedRow, error: updateError } = await cloud.from("pm04_workspaces")
          .update({ content: remote, revision: row.revision + 1 })
          .eq("user_id", owner).eq("revision", row.revision).select("revision").maybeSingle();
        if (updateError) throw updateError;
        if (!savedRow) continue;
        revision = savedRow.revision;
      }
      lastRevision = Number(revision);
      pending.splice(0, batch.length);
      for (const operation of pending) apply(remote, operation);
      if (JSON.stringify(workspace) !== JSON.stringify(remote)) {
        workspace = remote;
        refreshWorkspaceView();
      }
      await persist();
      syncProblem = false;
      $("status").textContent = "Connected";
      if (pending.length) queueSync();
      return true;
    }
    throw new Error("The workspace changed during sync. Sync will retry.");
  } catch (error) {
    syncProblem = true;
    $("status").textContent = error.message;
    return false;
  } finally {
    syncing = false;
    showSyncControls();
    if (syncAgain) {
      syncAgain = false;
      queueSync();
    }
  }
}

function navigate() {
  render();
  if (location.hash === "#sync") {
    showSyncControls();
    if (!$("settings").open) $("settings").showModal();
    if (userId) sync();
  } else if ($("settings").open) {
    $("settings").close();
  }
}
$("export-pending").onclick = () => {
  for (const operation of pending) operation.recoveryId ||= crypto.randomUUID();
  persist();
  const file = new Blob([JSON.stringify(pending)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  node("a", { href: url, download: "pm04-unsynced-changes.json" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$("connect").onsubmit = async (event) => {
  event.preventDefault();
  $("connect-button").disabled = true;
  $("status").textContent = "Signing in…";
  try {
    const { data, error } = await cloud.auth.signInWithPassword({
      email: $("email").value.trim(), password: $("password").value
    });
    if (error) throw error;
    if (userId !== data.user.id) resetGmailConnection();
    userId = data.user.id;
    const connected = await sync();
    watchWorkspace();
    if (connected) $("settings").close();
  } catch (error) {
    $("status").textContent = error.message;
  } finally {
    $("password").value = "";
    $("connect-button").disabled = false;
    showSyncControls();
  }
};
$("disconnect").onclick = async () => {
  const signedOut = await cloud.auth.signOut({ scope: "local" });
  if (signedOut.error) {
    $("status").textContent = signedOut.error.message;
    return;
  }
  resetGmailConnection();
  userId = null;
  watchWorkspace();
  syncProblem = false;
  $("status").textContent = "Disconnected";
  showSyncControls();
};
$("close").onclick = () => $("settings").close();
$("settings").addEventListener("close", () => {
  if (location.hash === "#sync") history.replaceState(null, "", location.pathname + location.search);
});
window.addEventListener("hashchange", navigate);
window.addEventListener("resize", () => {
  if (!$("view").querySelector(".gantt-view") || document.documentElement.clientWidth === ganttViewportWidth) return;
  if ($("view").querySelector("[data-gantt-dragging], [data-gantt-row-dragging]")) needsRender = true;
  else render();
});
window.addEventListener("focus", () => sync());
window.addEventListener("online", () => sync());
document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
document.addEventListener("focusout", () => {
  if (needsRender) window.setTimeout(() => {
    const active = document.activeElement;
    if (needsRender && !editingView(active)) render();
  }, 0);
});
setInterval(() => {
  if (!document.hidden && !syncing && (!realtimeReady || Date.now() - lastSyncAttempt >= 20000)) sync();
}, 3000);
let lastDay = new Date().toDateString();
setInterval(() => {
  const day = new Date().toDateString();
  if (day !== lastDay && !editingView(document.activeElement)) {
    lastDay = day;
    render();
  }
}, 30000);
$("status").textContent = "Connect this device";
if (database && legacyCache && await persist()) {
  try {
    if (localStorage.getItem(cacheKey) === legacyCache) localStorage.removeItem(cacheKey);
  } catch {
    // The IndexedDB copy has already been saved.
  }
}
navigate();
cloud.auth.getSession().then(({ data, error }) => {
  sessionReady = true;
  if (error) {
    $("status").textContent = error.message;
    showSyncControls();
    return;
  }
  userId = data.session?.user.id || null;
  showSyncControls();
  if (userId) {
    watchWorkspace();
    sync();
  }
});
