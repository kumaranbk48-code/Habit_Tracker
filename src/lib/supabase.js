import { createClient } from '@supabase/supabase-js';

const supabaseUrl =
  (import.meta.env ? import.meta.env.VITE_SUPABASE_URL : undefined) ||
  'https://unconfigured.supabase.co';
const supabaseAnonKey =
  (import.meta.env ? import.meta.env.VITE_SUPABASE_ANON_KEY : undefined) ||
  'unconfigured-anon-key';

const supabase = createClient(supabaseUrl, supabaseAnonKey);

export default supabase;
