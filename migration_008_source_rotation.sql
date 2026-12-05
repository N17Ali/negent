-- Keep the working IGN feed and its article history in place.
UPDATE sources SET active = 1 WHERE lower(trim(name)) <> 'ign' AND active <> 1;
