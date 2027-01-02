import React, { useState } from 'react';
import { GroupBookingLink, GroupMember } from '../types/travelGroup';
import { validateCustomShares } from '../utils/tripPlan';

export interface SplitChoice {
  mode: 'equal' | 'custom';
  people: { userId: string; displayName: string; email?: string; included: boolean; amount?: number }[];
}

interface SplitEditorProps {
  link: GroupBookingLink;
  members: GroupMember[];
  onSave: (split: SplitChoice) => Promise<void>;
  onCancel: () => void;
}

/** Choose who shares a cost, evenly or with custom amounts. */
export default function SplitEditor({ link, members, onSave, onCancel }: SplitEditorProps) {
  const [mode, setMode] = useState<'equal' | 'custom'>(
    link.costAllocation?.splitMode === 'custom' ? 'custom' : 'equal'
  );
  const [people, setPeople] = useState(() => {
    const participants = link.participants || [];
    const everyone = [
      ...participants.map((p) => ({ userId: p.userId, displayName: p.displayName, email: p.email })),
      ...members
        .filter((m) => m.status === 'active' && !participants.some((p) => p.userId === m.userId))
        .map((m) => ({ userId: m.userId, displayName: m.displayName, email: m.email })),
    ];
    return everyone.map((p) => {
      const existing = participants.find((x) => x.userId === p.userId);
      return {
        ...p,
        included: existing?.status === 'included',
        amount: existing?.status === 'included' ? String(existing.allocatedShareMzn ?? 0) : '',
      };
    });
  });
  const [guestName, setGuestName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const included = people.filter((p) => p.included);
  const equalShare = included.length ? Math.round(link.totalAmount / included.length) : 0;
  const problem =
    included.length === 0
      ? 'Include at least one person in the split.'
      : mode === 'custom'
      ? validateCustomShares(included.map((p) => (p.amount.trim() === '' ? 0 : Number(p.amount))), link.totalAmount)
      : null;

  const update = (userId: string, change: { included?: boolean; amount?: string }) =>
    setPeople((prev) => prev.map((p) => (p.userId === userId ? { ...p, ...change } : p)));

  const switchToCustom = () => {
    // Start from an even split that adds up exactly
    const base = Math.floor(link.totalAmount / Math.max(1, included.length));
    let remainder = link.totalAmount - base * included.length;
    setPeople((prev) => prev.map((p) => (p.included ? { ...p, amount: String(base + (remainder-- > 0 ? 1 : 0)) } : p)));
    setMode('custom');
  };

  const addGuest = () => {
    const name = guestName.trim();
    if (!name) return;
    setPeople((prev) => [
      ...prev,
      { userId: `ext_${Date.now()}`, displayName: name, email: '', included: true, amount: '' },
    ]);
    setGuestName('');
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await onSave({
        mode,
        people: people.map(({ amount, ...p }) => ({
          ...p,
          ...(mode === 'custom' && p.included ? { amount: Number(amount || 0) } : {}),
        })),
      });
    } catch (err: any) {
      setError(err?.message || 'Could not save the split. Please try again.');
      setSaving(false);
    }
  };

  return (
    <div className="p-4 bg-white border border-slate-200 rounded-2xl space-y-3 text-sm">
      <div className="flex gap-1 p-1 bg-slate-100 rounded-xl w-fit text-xs font-bold">
        <button type="button" aria-pressed={mode === 'equal'} onClick={() => setMode('equal')} className={`px-3 py-1.5 rounded-lg cursor-pointer ${mode === 'equal' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'}`}>
          Equal split
        </button>
        <button type="button" aria-pressed={mode === 'custom'} onClick={() => mode !== 'custom' && switchToCustom()} className={`px-3 py-1.5 rounded-lg cursor-pointer ${mode === 'custom' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'}`}>
          Custom amounts
        </button>
      </div>

      <ul className="space-y-2">
        {people.map((p) => (
          <li key={p.userId} className="flex items-center justify-between gap-3 min-h-9">
            <label className="flex items-center gap-2 min-w-0 cursor-pointer">
              <input type="checkbox" checked={p.included} onChange={(e) => update(p.userId, { included: e.target.checked })} className="w-4 h-4 accent-emerald-600" />
              <span className="truncate font-semibold text-slate-800">{p.displayName}</span>
            </label>
            {p.included &&
              (mode === 'equal' ? (
                <span className="text-slate-600 tabular-nums">MZN {equalShare.toLocaleString()}</span>
              ) : (
                <span className="flex items-center gap-1.5 text-slate-500 text-xs">
                  MZN
                  <input
                    type="number"
                    min={0}
                    step={1}
                    inputMode="numeric"
                    aria-label={`Share for ${p.displayName}`}
                    value={p.amount}
                    onChange={(e) => update(p.userId, { amount: e.target.value })}
                    className="w-28 px-2.5 py-1.5 border border-slate-300 rounded-lg text-right text-sm text-slate-900 tabular-nums"
                  />
                </span>
              ))}
          </li>
        ))}
      </ul>

      <div className="flex gap-2">
        <input
          value={guestName}
          maxLength={80}
          onChange={(e) => setGuestName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addGuest();
            }
          }}
          aria-label="Name of someone without a MozBook account"
          placeholder="Add someone without an account"
          className="flex-1 min-w-0 px-3 py-2 border border-slate-300 rounded-lg text-xs"
        />
        <button type="button" onClick={addGuest} disabled={!guestName.trim()} className="px-3 py-2 bg-slate-100 hover:bg-slate-200 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-50">
          Add
        </button>
      </div>

      {(problem || error) && <p role="alert" className="text-xs font-semibold text-amber-800">{error || problem}</p>}

      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={saving} className="px-3 py-2 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer">
          Cancel
        </button>
        <button type="button" onClick={save} disabled={saving || Boolean(problem)} className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-lg cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">
          {saving ? 'Saving...' : 'Save split'}
        </button>
      </div>
    </div>
  );
}
