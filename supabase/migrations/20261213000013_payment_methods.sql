-- New payment methods (own migration: enum values must be committed before use).
--   card            Visa / Mastercard (EFTPOS in the car, or a card payment link)
--   mobile_banking  mobile / internet banking transfer
--   kina_qr         Kina Bank QR code scan
--   bsp_pay_link    BSP payment link sent to the customer
alter type public.payment_method add value if not exists 'card';
alter type public.payment_method add value if not exists 'mobile_banking';
alter type public.payment_method add value if not exists 'kina_qr';
alter type public.payment_method add value if not exists 'bsp_pay_link';
