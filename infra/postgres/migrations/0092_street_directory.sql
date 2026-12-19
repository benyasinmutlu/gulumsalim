-- Licensed directory only. Never derive suggestions from customer addresses.
CREATE TABLE address_streets (
  neighborhood_id integer NOT NULL CHECK (neighborhood_id > 0),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  PRIMARY KEY (neighborhood_id, name)
);
