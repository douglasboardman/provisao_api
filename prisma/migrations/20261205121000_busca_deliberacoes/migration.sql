CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE TEXT SEARCH CONFIGURATION public.provisao_portugues (COPY = pg_catalog.portuguese);
ALTER TEXT SEARCH CONFIGURATION public.provisao_portugues
  ALTER MAPPING FOR word, hword, hword_part WITH public.unaccent, pg_catalog.portuguese_stem;
