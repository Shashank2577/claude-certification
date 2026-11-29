"use client";

import { useEffect, useState } from "react";
import { motion } from "motion/react";
import { clsx } from "clsx";
import { Check } from "lucide-react";
import { restoreTicks } from "@/lib/checklist-ticks";

const KEY = "ccp-exam-checklist";

/**
 * Exam-day checklist. Ticks are a per-device convenience, kept in localStorage by item text so they
 * survive the list being filtered per cert or reordered. Older saves stored positions; those are
 * read against the current list once and re-saved as text.
 */
export function Checklist({ items }: { items: string[] }) {
  const [ticked, setTicked] = useState<Set<string>>(new Set());

  useEffect(() => {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return;
      const { ticked: restored, migrated } = restoreTicks(JSON.parse(raw), items);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrating from localStorage
      setTicked(restored);
      if (migrated) localStorage.setItem(KEY, JSON.stringify([...restored]));
    } catch {}
  }, [items]);

  const toggle = (item: string) => {
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(item)) next.delete(item);
      else next.add(item);
      try {
        localStorage.setItem(KEY, JSON.stringify([...next]));
      } catch {}
      return next;
    });
  };

  return (
    <div>
      <p className="mb-3 text-sm text-muted tabular" aria-live="polite">
        {items.filter((x) => ticked.has(x)).length} of {items.length} ready
      </p>
      <ul className="space-y-1">
        {items.map((item, i) => {
          const on = ticked.has(item);
          return (
            <li key={i}>
              <button
                type="button"
                role="checkbox"
                aria-checked={on}
                onClick={() => toggle(item)}
                className="flex w-full items-start gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-surface-2/70"
              >
                <span className={clsx("mt-0.5 grid size-5 shrink-0 place-items-center rounded-md border transition-colors", on ? "border-good bg-good text-white" : "border-line-strong")}>
                  {on ? (
                    <motion.span initial={{ scale: 0.4 }} animate={{ scale: 1 }} transition={{ type: "spring", stiffness: 500, damping: 20 }}>
                      <Check size={13} strokeWidth={3} />
                    </motion.span>
                  ) : null}
                </span>
                <span className={clsx("transition-colors", on && "text-muted line-through decoration-line-strong")}>{item}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
