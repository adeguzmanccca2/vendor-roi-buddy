-- Let an email import profile decide WHICH DEALERSHIP its rows belong to.
--
-- A sender domain shared by several dealerships (e.g. @logos-tek.com for
-- Bayshore Ford, Bayshore Trucks and West Chester Fred Beans) routes each row
-- by a 'location' column matching api_credentials.location_label. CRM
-- reports like "Dealership Unsold Details" have no such column — they name
-- the store instead (Company = "Bayshore Ford Truck Sales") — so every row
-- was rejected. A profile can now say either:
--
--   organization_id  — every row in the file goes to this dealership, or
--   location_values  — { "<value in the Location-mapped column>": "<organization id>" },
--                      e.g. { "Bayshore Ford Truck Sales": "<Bayshore Ford's id>" },
--                      so one report layout can serve many stores.
--
-- Neither set = the original behaviour (Location column vs location_label).
-- api/inbound-email/dms.ts only ever routes to dealerships that have an
-- active credential on the sender's domain, whatever is stored here.

ALTER TABLE public.email_import_profiles
  ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES public.organizations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS location_values JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(location_values) = 'object');
