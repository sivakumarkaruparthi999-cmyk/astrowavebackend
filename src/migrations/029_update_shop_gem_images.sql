-- Replace generic/mismatched Unsplash photos in Astro Shop with dedicated authentic gem product photos
UPDATE pooja_services SET image_url = CASE slug
  WHEN 'natural-yellow-sapphire-pukhraj' THEN 'https://astrowave.it.com/gems/yellow-sapphire.jpg'
  WHEN 'royal-blue-sapphire-neelam' THEN 'https://astrowave.it.com/gems/blue-sapphire.jpg'
  WHEN 'natural-burmese-ruby-manikya' THEN 'https://astrowave.it.com/gems/ruby.jpg'
  WHEN 'natural-zambian-emerald-panna' THEN 'https://astrowave.it.com/gems/emerald.jpg'
  WHEN 'italian-red-coral-moonga' THEN 'https://astrowave.it.com/gems/red-coral.jpg'
  WHEN 'natural-south-sea-pearl-moti' THEN 'https://astrowave.it.com/gems/pearl.jpg'
  WHEN 'ceylon-hessonite-garnet-gomed' THEN 'https://astrowave.it.com/gems/hessonite-garnet.jpg'
  WHEN 'chrysoberyl-cats-eye-lehsuniya' THEN 'https://astrowave.it.com/gems/cats-eye.jpg'
  WHEN 'natural-white-zircon-shukra' THEN 'https://astrowave.it.com/gems/white-zircon.jpg'
  WHEN 'raw-pyrite-golden-wealth-cluster' THEN 'https://astrowave.it.com/gems/pyrite.jpg'
  WHEN 'natural-amethyst-crystal-cluster' THEN 'https://astrowave.it.com/gems/amethyst.jpg'
  WHEN 'natural-citrine-abundance-stone' THEN 'https://astrowave.it.com/gems/citrine.svg'
  WHEN '5-mukhi-authentic-rudraksha-japa-mala' THEN 'https://astrowave.it.com/gems/rudraksha-mala.jpg'
  WHEN '7-mukhi-mahalaxmi-certified-rudraksha' THEN 'https://astrowave.it.com/gems/rudraksha-pendant.jpg'
  WHEN 'shree-sampoorna-maha-laxmi-yantra' THEN 'https://astrowave.it.com/gems/shree-yantra.svg'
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
