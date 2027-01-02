import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarPlus, CheckCircle2, X } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { travelGroupService } from '../services/travelGroupService';
import { TravelGroup, TripPlanItemInput } from '../types/travelGroup';
import ModalShell from './ModalShell';

interface AddToTripButtonProps {
  /** Null until the traveller has chosen valid dates */
  item: TripPlanItemInput | null;
  /** Trip the traveller is already planning, if they came from one */
  groupId?: string | null;
  /** Set when changing an item that is already in the plan */
  planItemId?: string | null;
}

const AddToTripButton: React.FC<AddToTripButtonProps> = ({ item, groupId, planItemId }) => {
  const { user, login } = useAuth();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [addedToGroupId, setAddedToGroupId] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [trips, setTrips] = useState<TravelGroup[]>([]);
  const [newTripName, setNewTripName] = useState('');

  const run = async (task: () => Promise<void>) => {
    setSaving(true);
    setError('');
    try {
      await task();
    } catch (err: any) {
      setError(err?.message || 'Could not add this to your trip. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const addTo = (targetGroupId: string) =>
    run(async () => {
      await travelGroupService.savePlanItem(targetGroupId, item!, user!, planItemId);
      setAddedToGroupId(targetGroupId);
      setChoosing(false);
    });

  const createAndAdd = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const trip = await travelGroupService.createTravelGroup(user!, {
        name: newTripName.trim() || 'My trip',
        destination: item!.city || 'Mozambique',
        startDate: item!.dateOrStartDate,
        endDate: item!.endDate || item!.dateOrStartDate,
      });
      // Listed straight away so a failed add does not lead to a second, duplicate trip
      setTrips((prev) => [trip, ...prev]);
      await travelGroupService.savePlanItem(trip.id, item!, user!);
      setAddedToGroupId(trip.id);
      setChoosing(false);
    });
  };

  const handleClick = async () => {
    setAddedToGroupId(null);
    setError('');
    if (!user) {
      await login();
      return;
    }
    if (groupId) {
      await addTo(groupId);
      return;
    }
    await run(async () => {
      const groups = await travelGroupService.getUserGroups(user.uid, user.email);
      setTrips(groups.filter((g) => g.status === 'upcoming' || g.status === 'active'));
      setNewTripName(item?.city ? `${item.city} trip` : 'My trip');
      setChoosing(true);
    });
  };

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={handleClick}
        disabled={!item || saving}
        className="w-full py-2.5 rounded-xl border-2 border-[#009A60] text-[#008250] hover:bg-[#e6f7f0] disabled:border-gray-300 disabled:text-gray-400 disabled:hover:bg-transparent text-sm font-bold transition-colors cursor-pointer disabled:cursor-not-allowed flex items-center justify-center gap-2"
      >
        <CalendarPlus size={16} />
        <span>{saving ? 'Saving...' : planItemId ? 'Update in trip plan' : 'Add to trip plan'}</span>
      </button>
      {addedToGroupId ? (
        <p role="status" className="text-xs text-emerald-800 flex items-center justify-center gap-1.5">
          <CheckCircle2 size={14} className="shrink-0" />
          <span>Saved to your trip.</span>
          <Link to={`/travel-companion/group/${addedToGroupId}?tab=itinerary`} className="font-bold underline">
            View trip plan
          </Link>
        </p>
      ) : (
        <p className="text-center text-xs text-gray-500">Plan now, book later. Adding does not reserve it.</p>
      )}
      {error && !choosing && <p role="alert" className="text-center text-xs text-rose-700">{error}</p>}

      {choosing && (
        <ModalShell
          onClose={() => setChoosing(false)}
          locked={saving}
          label="Choose a trip"
          header={
            <div className="px-5 py-4 flex items-center justify-between border-b border-gray-100">
              <h3 className="text-base font-bold text-gray-900">Add to which trip?</h3>
              <button type="button" onClick={() => setChoosing(false)} aria-label="Close" className="p-2 rounded-full hover:bg-gray-100 cursor-pointer">
                <X size={18} />
              </button>
            </div>
          }
        >
          <div className="p-5 space-y-5">
            {trips.length > 0 && (
              <div className="space-y-2">
                {trips.map((trip) => (
                  <button
                    key={trip.id}
                    type="button"
                    disabled={saving}
                    onClick={() => addTo(trip.id)}
                    className="w-full p-3.5 rounded-xl border border-gray-200 hover:border-[#009A60] hover:bg-[#e6f7f0] text-left cursor-pointer transition-colors"
                  >
                    <span className="block text-sm font-bold text-gray-900">{trip.name}</span>
                    <span className="block text-xs text-gray-500">{trip.startDate} to {trip.endDate}</span>
                  </button>
                ))}
              </div>
            )}
            <form onSubmit={createAndAdd} className="space-y-2">
              <label htmlFor="new-trip-name" className="block text-xs font-bold text-gray-700">
                {trips.length > 0 ? 'Or start a new trip' : 'Name your trip'}
              </label>
              <div className="flex gap-2">
                <input
                  id="new-trip-name"
                  value={newTripName}
                  maxLength={120}
                  onChange={(e) => setNewTripName(e.target.value)}
                  className="flex-1 min-w-0 px-3 py-2.5 border border-gray-300 rounded-xl text-sm"
                />
                <button type="submit" disabled={saving} className="px-4 py-2.5 bg-[#009A60] hover:bg-[#008250] text-white rounded-xl text-sm font-bold cursor-pointer disabled:opacity-60">
                  Create and add
                </button>
              </div>
              <p className="text-xs text-gray-500">You can travel alone or invite friends later.</p>
            </form>
            {error && <p role="alert" className="text-xs text-rose-700">{error}</p>}
          </div>
        </ModalShell>
      )}
    </div>
  );
};

export default AddToTripButton;
