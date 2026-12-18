
# MozBookings — Google Analytics Setup

**Status:** Preparation only — not deployed  
**Website:** https://mozbookings.com  
**Repository:** elianom8-wq/mozbook-trips  
**Working branch:** analytics-preparation

## 1. Google tracking identifiers

| Service | Identifier |
|---|---|
| Google Analytics 4 (GA4) Measurement ID | G-25095FSEVW |
| Google Tag Manager Container | GTM-K6HMXJVP |
| Website | https://mozbookings.com |

These identifiers serve different purposes. GTM manages tags; GA4 collects website analytics data.

## 2. Current findings

- GA4 web stream has been created for MozBookings.
- Google reports that the website tag is not detected.
- The repository's current index.html does not contain a GTM installation snippet.
- The production Cloud Build trigger is named mozbook-deploy-eu.
- The trigger is configured for the branch pattern ^main$.
- Analytics preparation must not modify production application files.

## 3. Implementation approach

Use Google Tag Manager as the tag management layer and GA4 as the analytics destination.

Before implementation:

1. Inspect the existing GTM container.
2. Confirm whether a GA4 Google tag already exists.
3. Confirm that the destination Measurement ID is G-25095FSEVW.
4. Check for existing or duplicate GA4 installations.
5. Confirm whether the previously used Measurement ID G-ZNC4CCGWM1 is still active.
6. Select one authoritative GA4 property for production reporting.

Do not install duplicate Google tags.

## 4. Planned analytics events

### Website activity
- page_view
- scroll
- outbound_click

### Customer acquisition
- sign_up
- login
- partner_registration

### Discovery
- view_property
- view_activity
- view_trip
- search

### Booking funnel
- begin_checkout
- booking_created
- booking_confirmed
- payment_completed

Booking confirmation and payment completion must only be recorded after authoritative backend confirmation.

Never send passport details, payment credentials, personal documents or other sensitive information to Google Analytics.

## 5. Implementation requirements

- Support React Router navigation and single-page application page views.
- Avoid duplicate page_view events.
- Use consistent event naming.
- Use non-sensitive booking references only where appropriate.
- Do not expose personal information in event parameters.
- Ensure payment and booking events reflect authoritative backend states.
- Keep analytics optional and non-blocking if tracking fails.

## 6. Testing checklist

- Verify GTM installation.
- Verify GA4 connection.
- Test with Google Tag Assistant.
- Confirm events in GA4 DebugView.
- Check real-time visitor reporting.
- Test navigation between application routes.
- Test registration and booking events.
- Check for duplicate events.
- Verify that failed or abandoned bookings are not reported as confirmed.

## 7. Deployment restrictions

This document is preparation only.

Do not:
- Modify index.html yet.
- Change production environment variables.
- Modify booking or payment logic.
- Change Cloud Build configuration.
- Merge this branch into main.
- Trigger production deployment.

The intended production environment remains Google Cloud Run in europe-west1, with the existing Firebase Hosting architecture preserved.

## 8. Final acceptance criteria

Analytics implementation can proceed only after:

- Existing GTM configuration has been inspected.
- The authoritative GA4 property has been confirmed.
- Application changes have been reviewed.
- Automated tests pass.
- Analytics events have been verified.
- Production deployment has been explicitly approved.

**Document purpose:** Preserve the Analytics implementation plan while MozBookings production development continues independently.
