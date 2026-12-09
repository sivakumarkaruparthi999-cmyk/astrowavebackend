-- Serve authentic Astro Shop gem assets directly from backend static CDN (/gems)
UPDATE pooja_services SET image_url = CASE slug
  WHEN 'natural-yellow-sapphire-pukhraj' THEN 'https://astrowavebackend-production.up.railway.app/gems/yellow-sapphire.jpg'
  WHEN 'royal-blue-sapphire-neelam' THEN 'https://astrowavebackend-production.up.railway.app/gems/blue-sapphire.jpg'
  WHEN 'natural-burmese-ruby-manikya' THEN 'https://astrowavebackend-production.up.railway.app/gems/ruby.jpg'
  WHEN 'natural-zambian-emerald-panna' THEN 'https://astrowavebackend-production.up.railway.app/gems/emerald.jpg'
  WHEN 'italian-red-coral-moonga' THEN 'https://astrowavebackend-production.up.railway.app/gems/red-coral.jpg'
  WHEN 'natural-south-sea-pearl-moti' THEN 'https://astrowavebackend-production.up.railway.app/gems/pearl.jpg'
  WHEN 'ceylon-hessonite-garnet-gomed' THEN 'https://astrowavebackend-production.up.railway.app/gems/hessonite-garnet.jpg'
  WHEN 'chrysoberyl-cats-eye-lehsuniya' THEN 'https://astrowavebackend-production.up.railway.app/gems/cats-eye.jpg'
  WHEN 'natural-white-zircon-shukra' THEN 'https://astrowavebackend-production.up.railway.app/gems/white-zircon.jpg'
  WHEN 'raw-pyrite-golden-wealth-cluster' THEN 'https://astrowavebackend-production.up.railway.app/gems/pyrite.jpg'
  WHEN 'natural-amethyst-crystal-cluster' THEN 'https://astrowavebackend-production.up.railway.app/gems/amethyst.jpg'
  WHEN 'natural-citrine-abundance-stone' THEN 'https://astrowavebackend-production.up.railway.app/gems/citrine.svg'
  WHEN '5-mukhi-authentic-rudraksha-japa-mala' THEN 'https://astrowavebackend-production.up.railway.app/gems/rudraksha-mala.jpg'
  WHEN '7-mukhi-mahalaxmi-certified-rudraksha' THEN 'https://astrowavebackend-production.up.railway.app/gems/rudraksha-pendant.jpg'
  WHEN 'shree-sampoorna-maha-laxmi-yantra' THEN 'https://astrowavebackend-production.up.railway.app/gems/shree-yantra.svg'
  ELSE image_url
END
WHERE slug IN (
  'natural-yellow-sapphire-pukhraj',
  'royal-blue-sapphire-neelam',
  'natural-burmese-ruby-manikya',
  'natural-zambian-emerald-panna',
  'italian-red-coral-moonga',
  'natural-south-sea-pearl-moti',
  'ceylon-hessonite-garnet-gomed',
  'chrysoberyl-cats-eye-lehsuniya',
  'natural-white-zircon-shukra',
  'raw-pyrite-golden-wealth-cluster',
  'natural-amethyst-crystal-cluster',
  'natural-citrine-abundance-stone',
  '5-mukhi-authentic-rudraksha-japa-mala',
  '7-mukhi-mahalaxmi-certified-rudraksha',
  'shree-sampoorna-maha-laxmi-yantra'
);
