import { View, Text, FlatList, StyleSheet, ActivityIndicator } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { COLORS } from '@/constants';
import { ScreenHeader } from '@/components/ui/ScreenHeader';
import { Card } from '@/components/ui/Card';
import { PaymentStatusBadge } from '@/components/ui/Badge';
import { supabase } from '@/lib/supabase';

interface RosterRow {
  booking_id: string;
  student_id: string;
  student_name: string;
  guardian_name: string | null; // set when the account is a child's, signed for by this parent
  booked_at: string;
  payment_method: string;
  payment_status: 'pending' | 'paid' | 'refunded' | 'no_refund';
  membership_id: string | null;
  membership_tier: string | null;
  membership_payment_method: string | null;
  membership_payment_status: string | null;
  follow_up_amount_pence: number | null;
  cash_pending: boolean;
}

export default function MyClassRosterScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = useSafeAreaInsets();

  const { data: sessionData, isLoading: loadingSession } = useQuery({
    queryKey: ['class_session', id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('class_sessions')
        .select('*, class_templates(name)')
        .eq('id', id)
        .single();
      if (error) throw error;
      return data;
    },
  });

  const { data: bookings, isLoading: loadingBookings, refetch } = useQuery<RosterRow[]>({
    queryKey: ['roster', id],
    queryFn: async () => {
      const { data, error } = await supabase.rpc('get_class_roster', { p_session_id: id });
      if (error) throw error;
      return (data ?? []) as RosterRow[];
    },
  });

  const isLoading = loadingSession || loadingBookings;

  if (isLoading) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator color={COLORS.accent} />
      </View>
    );
  }

  const session = sessionData as any;
  const dateStr = session
    ? new Date(session.session_date).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
    : '';

  return (
    <View style={[styles.container, { paddingBottom: insets.bottom }]}>
      <ScreenHeader title="Class Roster" showBack />

      <View style={styles.header}>
        <Text style={styles.className}>{session?.class_templates?.name}</Text>
        <Text style={styles.classTime}>
          {dateStr} · {session?.start_time?.slice(0, 5)}–{session?.end_time?.slice(0, 5)}
        </Text>
        <Text style={styles.bookingCount}>{bookings?.length ?? 0} booked</Text>
      </View>

      <FlatList
        data={bookings ?? []}
        keyExtractor={(item) => item.booking_id}
        contentContainerStyle={styles.list}
        onRefresh={refetch}
        refreshing={loadingBookings}
        renderItem={({ item }) => {
          return (
            <Card style={styles.studentCard}>
              <View style={styles.studentRow}>
                <View style={styles.flex}>
                  <Text style={styles.studentName}>{item.student_name}</Text>
                  {item.guardian_name && <Text style={styles.guardianName}>Parent: {item.guardian_name}</Text>}
                  <View style={styles.badgeRow}>
                    <PaymentStatusBadge
                      status={item.payment_status}
                      method={item.payment_method}
                    />
                  </View>
                </View>
              </View>
            </Card>
          );
        }}
        ListEmptyComponent={
          <Text style={styles.emptyText}>No bookings yet for this class.</Text>
        }
        ItemSeparatorComponent={() => <View style={{ height: 10 }} />}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.black },
  loading: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: COLORS.black },
  header: { padding: 16, borderBottomWidth: 1, borderBottomColor: COLORS.grey[800] },
  className: { color: COLORS.white, fontSize: 20, fontWeight: '800', marginBottom: 4 },
  classTime: { color: COLORS.grey[400], fontSize: 14, marginBottom: 4 },
  bookingCount: { color: COLORS.grey[600], fontSize: 13 },
  list: { padding: 16 },
  studentCard: { padding: 12 },
  studentRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  flex: { flex: 1, gap: 6 },
  studentName: { color: COLORS.white, fontSize: 15, fontWeight: '600' },
  guardianName: { color: COLORS.grey[400], fontSize: 13 },
  badgeRow: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  emptyText: { color: COLORS.grey[600], textAlign: 'center', paddingTop: 40, fontSize: 15 },
});
