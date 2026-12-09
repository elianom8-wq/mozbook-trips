import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ShieldCheck, UserPlus, LogIn, ArrowLeft, Loader2, CheckCircle2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import MozBookLogo from './MozBookLogo';
import { setPostAuthRedirectPath, isPartnerOnboardingOrHostingPath } from '../services/authSessionManager';

interface PartnerAuthGateProps {
  targetPath?: string;
  title?: string;
  description?: string;
}

export default function PartnerAuthGate({
  targetPath,
  title = 'Become a MozBook Partner',
  description = 'Create an account or log in to access Partner Onboarding, register your accommodation, activities, trips, transport, or DMC services, and manage bookings.'
}: PartnerAuthGateProps) {
  const { loading, openAuthModal } = useAuth();
  const location = useLocation();

  const resolvedTarget =
    targetPath ||
    (isPartnerOnboardingOrHostingPath(`${location.pathname}${location.search}`)
      ? `${location.pathname}${location.search}`
      : '/partner');

  const handleTriggerAuth = (mode: 'login' | 'signup') => {
    setPostAuthRedirectPath(resolvedTarget);
    openAuthModal(mode);
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-gray-50 via-white to-gray-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-3xl border border-gray-200 p-8 max-w-md w-full text-center space-y-4 shadow-sm">
          <Loader2 size={32} className="animate-spin text-[#009A60] mx-auto" />
          <p className="text-sm font-semibold text-gray-700">Verifying your MozBook session...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-gray-50 via-white to-gray-50 flex items-center justify-center px-4 py-12 pb-28">
      <div className="bg-white rounded-3xl border border-gray-200 shadow-xl max-w-lg w-full overflow-hidden">
        <div className="px-6 sm:px-8 pt-8 pb-6 bg-gradient-to-b from-[#e6f7f0]/70 to-transparent border-b border-gray-100 text-center space-y-3">
          <div className="flex justify-center">
            <MozBookLogo variant="full" size="md" />
          </div>
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#e6f7f0] text-[#009A60] text-xs font-bold uppercase tracking-wider border border-[#a4e4c7]">
            <ShieldCheck size={14} />
            <span>Partner Authentication Required</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-black text-gray-950 tracking-tight">
            {title}
          </h1>
          <p className="text-sm text-gray-600 leading-relaxed max-w-md mx-auto">
            {description}
          </p>
        </div>

        <div className="p-6 sm:p-8 space-y-5">
          <div className="bg-gray-50 rounded-2xl border border-gray-200/80 p-4 space-y-2.5 text-xs text-gray-700">
            <div className="flex items-center gap-2">
              <CheckCircle2 size={15} className="text-[#009A60] shrink-0" />
              <span>Onboard Accommodation, Activities, Trips & Tours, Transport, or Travel / DMC</span>
            </div>
            <div className="flex items-center gap-2">
              <CheckCircle2 size={15} className="text-[#009A60] shrink-0" />
              <span>Save drafts securely under your verified partner account</span>
            </div>
            <div className="flex items-center gap-2">
              <CheckCircle2 size={15} className="text-[#009A60] shrink-0" />
              <span>Manage identity verification, listings, and bookings in one dashboard</span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => handleTriggerAuth('signup')}
              className="w-full inline-flex items-center justify-center gap-2 py-3.5 px-4 bg-[#009A60] hover:bg-[#008250] text-white font-bold text-sm rounded-2xl shadow-md hover:shadow-lg transition-all cursor-pointer"
            >
              <UserPlus size={17} />
              <span>Create an Account</span>
            </button>
            <button
              type="button"
              onClick={() => handleTriggerAuth('login')}
              className="w-full inline-flex items-center justify-center gap-2 py-3.5 px-4 bg-white hover:bg-[#e6f7f0] text-gray-900 hover:text-[#009A60] border-2 border-gray-200 hover:border-[#009A60] font-bold text-sm rounded-2xl transition-all cursor-pointer"
            >
              <LogIn size={17} />
              <span>Log In</span>
            </button>
          </div>

          <div className="pt-2 border-t border-gray-100 flex items-center justify-between text-xs">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-gray-500 hover:text-gray-900 font-semibold transition-colors"
            >
              <ArrowLeft size={14} />
              <span>Return to MozBook</span>
            </Link>
            <span className="text-gray-400">Secured by Firebase Auth</span>
          </div>
        </div>
      </div>
    </div>
  );
}
