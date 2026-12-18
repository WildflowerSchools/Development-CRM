-- Reference rows for the CI database used by the PR checks workflow.
-- The API test setup (artifacts/api-server/src/test/global-setup.ts) mirrors
-- entities, regions and fiscal_years from DATABASE_URL into its own test
-- database. In Replit that source is the dev database; in CI it is a fresh
-- database, so seed the fund entities the migrations create and the fiscal
-- years. No donor or other CRM data belongs here.
INSERT INTO entities (id, name, active, fiscally_sponsored, expects_payment) VALUES
  ('wildflower_foundation',      'Wildflower Foundation',                                  true, false, true),
  ('embracing_equity',           'Embracing Equity',                                       true, false, true),
  ('black_wildflowers_fund',     'Black Wildflowers Fund',                                 true, false, true),
  ('tierra_indigena',            'Tierra Indígena',                                        true, false, true),
  ('observation_support_tech',   'Observation Support Technologies / Observant Education', true, false, true),
  ('rising_tide',                'Rising Tide',                                            true, false, true),
  ('direct_to_school',           'Direct to School',                                       true, false, false),
  ('wildflower_foundation_tsne', 'Wildflower Foundation TSNE',                             true, false, false)
ON CONFLICT (id) DO NOTHING;

-- Fiscal years run July 1 to June 30 and are named for the year they end in.
INSERT INTO fiscal_years (id, label, start_date, end_date)
SELECT 'fy' || y, 'FY' || y, make_date(y - 1, 7, 1), make_date(y, 6, 30)
FROM generate_series(2014, 2035) AS y
ON CONFLICT (id) DO NOTHING;
