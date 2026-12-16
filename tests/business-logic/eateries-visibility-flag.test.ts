import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import fs from 'fs';
import path from 'path';
import FloatingBottomBar from '../../src/components/FloatingBottomBar';
import { FEATURE_FLAGS } from '../../src/config/featureFlags';

describe('Eateries Temporary Visibility Gating & Preservation', () => {
  const appPath = path.resolve(__dirname, '../../src/App.tsx');
  const bottomBarPath = path.resolve(__dirname, '../../src/components/FloatingBottomBar.tsx');
  const discoverPath = path.resolve(__dirname, '../../src/pages/Discover.tsx');
  const eateriesPath = path.resolve(__dirname, '../../src/pages/Eateries.tsx');
  const serverPath = path.resolve(__dirname, '../../server.ts');
  const listingDetailsPath = path.resolve(__dirname, '../../src/pages/ListingDetails.tsx');
  const checkoutModalPath = path.resolve(__dirname, '../../src/components/CheckoutSummaryModal.tsx');

  const appContent = fs.readFileSync(appPath, 'utf-8');
  const bottomBarContent = fs.readFileSync(bottomBarPath, 'utf-8');
  const discoverContent = fs.readFileSync(discoverPath, 'utf-8');
  const serverContent = fs.readFileSync(serverPath, 'utf-8');
  const listingDetailsContent = fs.readFileSync(listingDetailsPath, 'utf-8');
  const checkoutModalContent = fs.readFileSync(checkoutModalPath, 'utf-8');

  it('defaults FEATURE_FLAGS.SHOW_EATERIES_FEATURE to false', () => {
    expect(FEATURE_FLAGS.SHOW_EATERIES_FEATURE).toBe(false);
  });

  it('omits the Eateries tab when rendering FloatingBottomBar while preserving other quick links', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/discover'] },
        React.createElement(FloatingBottomBar)
      )
    );

    expect(html).not.toContain('/eateries');
    expect(html).not.toContain('floating-nav-eateries');
    expect(html).not.toContain('Eateries &amp; Check-in');

    expect(html).toContain('/info-hub');
    expect(html).toContain('/trips');
    expect(html).toContain('/travel-companion');
    expect(html).toContain('/emergency');
  });

  it('gates direct /eateries access and footer link in App.tsx behind FEATURE_FLAGS.SHOW_EATERIES_FEATURE', () => {
    expect(appContent).toContain("import Eateries from './pages/Eateries'");
    expect(appContent).toContain("import { FEATURE_FLAGS } from './config/featureFlags'");
    expect(appContent).toContain('FEATURE_FLAGS.SHOW_EATERIES_FEATURE ?');
    expect(appContent).toContain('<Navigate to="/discover" replace />');
    expect(appContent).toMatch(/\{FEATURE_FLAGS\.SHOW_EATERIES_FEATURE\s*&&\s*\([\s\S]*?to="\/eateries"/);
  });

  it('gates Discover.tsx Eateries fetch, hero button, and section behind FEATURE_FLAGS.SHOW_EATERIES_FEATURE', () => {
    expect(discoverContent).toContain("import { FEATURE_FLAGS } from '../config/featureFlags'");
    expect(discoverContent).toContain('if (!FEATURE_FLAGS.SHOW_EATERIES_FEATURE) return;');
    expect(discoverContent).toMatch(/\{FEATURE_FLAGS\.SHOW_EATERIES_FEATURE\s*&&\s*\([\s\S]*?<section id="restaurants-eateries">/);
    expect(bottomBarContent).toContain('FEATURE_FLAGS.SHOW_EATERIES_FEATURE');
  });

  it('keeps Eateries.tsx and backend Places / check-in / review endpoints intact', () => {
    expect(fs.existsSync(eateriesPath)).toBe(true);
    const eateriesContent = fs.readFileSync(eateriesPath, 'utf-8');
    expect(eateriesContent).toContain('/api/places/nearby');
    expect(eateriesContent).toContain('/api/check-ins');
    expect(eateriesContent).toContain('/api/reviews');

    expect(serverContent).toContain('app.post("/api/places/nearby"');
    expect(serverContent).toContain('app.post("/api/places/search"');
    expect(serverContent).toContain('app.get("/api/places/details/:placeId"');
    expect(serverContent).toContain('app.get("/api/places/photo"');
    expect(serverContent).toContain('app.get("/api/check-ins"');
    expect(serverContent).toContain('app.post("/api/check-ins"');
    expect(serverContent).toContain('app.get("/api/reviews"');
    expect(serverContent).toContain('app.post("/api/reviews"');
  });

  it('removes "What\'s nearby?" from ListingDetails.tsx while retaining "Where you\'ll be", reservation flow, and clean checkout modal', () => {
    expect(listingDetailsContent).not.toMatch(/what['’]?s\s+nearby/i);
    expect(listingDetailsContent).toContain("Where you'll be");
    expect(listingDetailsContent).toContain('Reserve Now');
    expect(checkoutModalContent).not.toMatch(/what['’]?s\s+nearby/i);
  });
});
