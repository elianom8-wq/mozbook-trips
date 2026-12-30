import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight, Calendar, Compass, Luggage, Route } from 'lucide-react';
import { GroupBookingLink, GroupMember, TravelGroup } from '../types/travelGroup';
import { MOZAMBIQUE_DESTINATIONS } from '../types/activityTrip';
import { travelGroupService } from '../services/travelGroupService';
import { formatIsoDateCalendar } from '../utils/minimumStay';
import {
  buildPlanItemUrl,
  getShareForUser,
  getTripDateNotes,
  getTripRoute,
  isPlannedLink,
  summariseTrip,
} from '../utils/tripPlan';
import SplitEditor, { SplitChoice } from './SplitEditor';

/** Search stays or activities in any destination without leaving the trip. */
export function TripBrowseBar({ group }: { group: TravelGroup }) {
  const groupCity = group.destination.split(',')[0].trim();
  const [city, setCity] = useState(groupCity);
  const cities = [groupCity, ...MOZAMBIQUE_DESTINATIONS.filter((d) => d !== groupCity)];

  return (
    <div className="flex flex-col sm:flex-row sm:items-end gap-3">
      <label className="flex-1 text-xs font-bold text-slate-700 space-y-1.5">
        <span className="block">Where to?</span>
        <select value={city} onChange={(e) => setCity(e.target.value)} className="w-full px-3 py-2.5 bg-white border border-slate-300 rounded-xl text-sm font-semibold text-slate-900 cursor-pointer">
          {cities.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
      </label>
      <div className="grid grid-cols-2 gap-2">
        <Link to={`/?destination=${encodeURIComponent(city)}&groupId=${group.id}`} className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs transition-colors">
          <Luggage size={15} />
          <span>Find stays</span>
        </Link>
        <Link to={`/trips?city=${encodeURIComponent(city)}&groupId=${group.id}`} className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs transition-colors">
          <Compass size={15} />
          <span>Find activities</span>
        </Link>
      </div>
    </div>
  );
}

interface TripPlannerProps {
  group: TravelGroup;
  members: GroupMember[];
  links: GroupBookingLink[];
  currentUserId: string;
  onChanged: () => Promise<void>;
}

const formatDate = (iso: string) => formatIsoDateCalendar(iso, { weekday: 'short', day: 'numeric', month: 'short' });

export default function TripPlanner({ group, members, links, currentUserId, onChanged }: TripPlannerProps) {
  const [editingSplit, setEditingSplit] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState('');

  const summary = summariseTrip(links, currentUserId);
  const route = getTripRoute(links);
  const dateNotes = getTripDateNotes(links, group.startDate, group.endDate);

  const handleRemove = async (link: GroupBookingLink) => {
    if (!window.confirm(`Remove "${link.title}" from the trip plan?`)) return;
    setRemoving(link.id);
    setError('');
    try {
      await travelGroupService.removePlanItem(group.id, link.bookingId, currentUserId);
      await onChanged();
    } catch (err: any) {
      setError(err?.message || 'Could not remove this item. Please try again.');
    } finally {
      setRemoving(null);
    }
  };

  const handleSaveSplit = async (link: GroupBookingLink, split: SplitChoice) => {
    await travelGroupService.updateCostSplit(group.id, link.bookingId, split, currentUserId);
    await onChanged();
    setEditingSplit(null);
  };

  return (
    <div className="bg-white rounded-3xl p-5 md:p-8 border border-slate-200 shadow-sm space-y-6">
      <div className="space-y-1">
        <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
          <Calendar size={20} className="text-emerald-600" />
          <span>Trip plan</span>
        </h2>
        <p className="text-sm text-slate-600">
          Add as many places and activities as you like, then book each one when you are ready.
        </p>
      </div>

      <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200">
        <TripBrowseBar group={group} />
      </div>

      {links.length === 0 ? (
        <div className="py-10 text-center space-y-2">
          <Route size={40} className="mx-auto text-slate-300" />
          <h3 className="font-bold text-slate-800 text-sm">Your trip is empty</h3>
          <p className="text-sm text-slate-500 max-w-sm mx-auto">
            Pick a destination above, open a stay or activity, and choose “Add to trip plan”.
          </p>
        </div>
      ) : (
        <>
          {route.length > 1 && (
            <p className="flex flex-wrap items-center gap-2 text-sm font-bold text-slate-800">
              {route.map((city, i) => (
                <React.Fragment key={`${city}-${i}`}>
                  {i > 0 && <ArrowRight size={14} className="text-slate-400" />}
                  <span>{city}</span>
                </React.Fragment>
              ))}
            </p>
          )}

          {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}

          <ol className="space-y-4">
            {links.map((link) => {
              const planned = isPlannedLink(link);
              const mode = link.costAllocation?.splitMode || 'equal';
              const included = (link.participants || []).filter((p) => p.status === 'included');
              const canManage = group.ownerId === currentUserId || link.createdByUserId === currentUserId;
              const isIndividual = mode === 'individual';
              const alreadyJoined = links.some(
                (l) => l.itemId === link.itemId && l.dateOrStartDate === link.dateOrStartDate && l.createdByUserId === currentUserId
              );
              const joinUrl = isIndividual && link.itemId && !alreadyJoined
                ? buildPlanItemUrl({ ...link, adults: 1, children: 0 }).replace(/planItemId=[^&]*&/, '')
                : null;

              return (
                <li key={link.id} className="bg-slate-50 border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-3">
                  <div className="flex gap-4">
                    {link.image && (
                      <img src={link.image} alt="" className="hidden sm:block w-20 h-20 rounded-xl object-cover shrink-0" referrerPolicy="no-referrer" />
                    )}
                    <div className="flex-1 min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
                        <span className={`px-2 py-0.5 rounded-full ${planned ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-800'}`}>
                          {planned ? 'Planned, not booked' : link.status === 'cancelled' ? 'Cancelled' : link.paymentStatus === 'paid' ? 'Booked and paid' : 'Reserved, not paid'}
                        </span>
                        {link.city && <span className="text-slate-500">{link.city}</span>}
                      </div>
                      <h3 className="font-bold text-base text-slate-900">{link.title}</h3>
                      <p className="text-sm text-slate-600">
                        {formatDate(link.dateOrStartDate)}
                        {link.endDate ? ` to ${formatDate(link.endDate)}` : ''}
                        {link.time ? `, ${link.time}` : ''}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <span className="block font-extrabold text-slate-900 tabular-nums">MZN {link.totalAmount.toLocaleString()}</span>
                      {planned && <span className="text-xs text-slate-500">estimate</span>}
                    </div>
                  </div>

                  {(dateNotes[link.id] || []).map((note) => (
                    <p key={note} className="flex items-center gap-1.5 text-xs font-semibold text-amber-800">
                      <AlertTriangle size={14} className="shrink-0" />
                      <span>{note}</span>
                    </p>
                  ))}

                  {editingSplit === link.id ? (
                    <SplitEditor link={link} members={members} onSave={(split) => handleSaveSplit(link, split)} onCancel={() => setEditingSplit(null)} />
                  ) : (
                    <div className="pt-3 border-t border-slate-200 text-sm text-slate-700 space-y-1">
                      {isIndividual ? (
                        <p>Individual booking for {link.createdByName}. Everyone books and pays for their own place.</p>
                      ) : (
                        <p>
                          {included.length === 0
                            ? 'No split set yet.'
                            : `Split ${mode === 'custom' ? 'with custom amounts' : 'equally'}: ${included
                                .map((p) => `${p.displayName} MZN ${(p.allocatedShareMzn ?? 0).toLocaleString()}`)
                                .join(', ')}`}
                        </p>
                      )}
                      {link.costAllocation?.notes && <p className="text-xs text-amber-800">{link.costAllocation.notes}</p>}
                      {!isIndividual && (
                        <p className="font-bold text-slate-900">Your share: MZN {getShareForUser(link, currentUserId).toLocaleString()}</p>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
                    {planned && link.itemId && (!isIndividual || link.createdByUserId === currentUserId) && (
                      <Link to={buildPlanItemUrl(link)} className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl transition-colors">
                        Book or change dates
                      </Link>
                    )}
                    {joinUrl && (
                      <Link to={joinUrl} className="px-4 py-2 border border-emerald-600 text-emerald-800 hover:bg-emerald-50 rounded-xl transition-colors">
                        I want to go too
                      </Link>
                    )}
                    {!planned && link.createdByUserId === currentUserId && (
                      <Link to={`/booking/${link.bookingId}/status?ref=${encodeURIComponent(link.bookingRef || '')}`} className="px-4 py-2 bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 rounded-xl transition-colors">
                        View booking
                      </Link>
                    )}
                    {!isIndividual && canManage && editingSplit !== link.id && (
                      <button type="button" onClick={() => setEditingSplit(link.id)} className="px-4 py-2 bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 rounded-xl cursor-pointer transition-colors">
                        Edit split
                      </button>
                    )}
                    {planned && canManage && (
                      <button type="button" disabled={removing === link.id} onClick={() => handleRemove(link)} className="px-3 py-2 text-slate-500 hover:text-rose-700 cursor-pointer">
                        {removing === link.id ? 'Removing...' : 'Remove'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>

          <div className="p-4 sm:p-5 bg-emerald-50 border border-emerald-200 rounded-2xl space-y-2">
            <div className="flex justify-between text-sm text-slate-700">
              <span>Trip total ({summary.bookedCount} booked, {summary.plannedCount} planned)</span>
              <span className="font-bold tabular-nums">MZN {summary.total.toLocaleString()}</span>
            </div>
            <div className="flex justify-between text-base font-extrabold text-emerald-900">
              <span>Your share</span>
              <span className="tabular-nums">MZN {summary.myShare.toLocaleString()}</span>
            </div>
            <p className="text-xs text-slate-600">
              Whoever books a shared stay pays the full price, then the others pay them back. Prices for planned items are confirmed when you book.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
