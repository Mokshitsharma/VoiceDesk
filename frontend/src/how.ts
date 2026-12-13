import './fonts';
import './styles.css';

/** Renders the Markdown tables of backend/eval/results.md (served at /eval/results). */
function tablesFrom(md: string): string[][][] {
  const tables: string[][][] = [];
  let cur: string[][] | null = null;
  for (const line of md.split(/\r?\n/)) {
    if (/^\s*\|/.test(line)) {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim().replace(/\*\*/g, ''));
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      (cur ??= []).push(cells);
    } else if (cur) {
      tables.push(cur);
      cur = null;
    }
  }
  if (cur) tables.push(cur);
  return tables;
}

async function load() {
  const note = document.getElementById('evalNote')!;
  const out = document.getElementById('evalTables')!;
  try {
    const res = await fetch('/eval/results');
    if (!res.ok) throw new Error(String(res.status));
    const md = await res.text();
    const head = md.split(/\r?\n/).find((l) => /^\S/.test(l) && !l.startsWith('#') && !l.startsWith('|'));
    note.textContent = head?.replace(/`/g, '') || 'Results of the scripted negotiations against the engine and the guard.';
    for (const t of tablesFrom(md)) {
      const table = document.createElement('table');
      table.className = 'evals';
      t.forEach((cells, i) => {
        const tr = document.createElement('tr');
        for (const c of cells) {
          const cell = document.createElement(i === 0 ? 'th' : 'td');
          cell.textContent = c;
          tr.append(cell);
        }
        table.append(tr);
      });
      out.append(table);
    }
  } catch {
    note.textContent = 'No evaluation results on this server yet. Run npm run eval in backend/ to make them.';
  }
}
load();
