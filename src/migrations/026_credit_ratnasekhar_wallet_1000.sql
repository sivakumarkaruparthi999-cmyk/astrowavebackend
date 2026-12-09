-- Idempotent wallet credit of ₹1000.00 for ratnasekharnaidu86@gmail.com
DO $$
DECLARE
  v_user_id UUID;
  v_new_balance NUMERIC(12,2);
  v_ref_id UUID := '00000000-0000-4000-8000-000000001001';
BEGIN
  SELECT id INTO v_user_id
  FROM users
  WHERE LOWER(TRIM(email)) = 'ratnasekharnaidu86@gmail.com'
  LIMIT 1;

  IF v_user_id IS NOT NULL THEN
    INSERT INTO wallets (user_id, balance, currency, updated_at)
    VALUES (v_user_id, 0.00, 'INR', NOW())
    ON CONFLICT (user_id) DO NOTHING;

    IF NOT EXISTS (
      SELECT 1 FROM wallet_transactions
      WHERE wallet_id = v_user_id
        AND reference_type = 'admin_credit'
        AND reference_id = v_ref_id
    ) THEN
      UPDATE wallets
      SET balance = balance + 1000.00,
          updated_at = NOW()
      WHERE user_id = v_user_id
      RETURNING balance INTO v_new_balance;

      INSERT INTO wallet_transactions (
        id, wallet_id, amount, type, balance_after, reference_type, reference_id, description, created_at
      ) VALUES (
        gen_random_uuid(),
        v_user_id,
        1000.00,
        'credit',
        v_new_balance,
        'admin_credit',
        v_ref_id,
        'Admin wallet credit of ₹1000.00 for ratnasekharnaidu86@gmail.com',
        NOW()
      );
    END IF;
  END IF;
END $$;
