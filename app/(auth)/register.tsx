import { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Link, router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useAuth } from '@/hooks/useAuth';
import { COLORS } from '@/constants';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { AddChildForm } from '@/components/AddChildForm';
import { formatUKDate, fromISODate } from '@/lib/waiver';
import { NewChild } from '@/types';

export default function RegisterScreen() {
  const { signUp } = useAuth();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [children, setChildren] = useState<NewChild[]>([]);
  const [showAddChild, setShowAddChild] = useState(false);

  async function handleRegister() {
    if (!fullName.trim() || !email.trim() || !password) {
      Alert.alert('Missing fields', 'Please fill in your name, email and password.');
      return;
    }
    if (password.length < 8) {
      Alert.alert('Weak password', 'Password must be at least 8 characters.');
      return;
    }
    if (password !== confirmPassword) {
      Alert.alert('Passwords do not match', 'Please re-enter your password.');
      return;
    }

    setIsLoading(true);
    let signedIn = false;
    try {
      // Email confirmation is off, so signUp normally signs the user straight
      // in and AuthGuard routes them on to the waiver screen.
      signedIn = await signUp(email.trim().toLowerCase(), password, fullName.trim(), phone.trim() || undefined, children);
      if (!signedIn) {
        // Confirmation switched back on in Supabase: no session until they verify.
        Alert.alert(
          'Check your email',
          'We sent you a verification link. Click it to activate your account.',
          [{ text: 'OK', onPress: () => router.replace('/(auth)/login') }],
        );
      }
    } catch (err) {
      Alert.alert('Registration failed', err instanceof Error ? err.message : 'Please try again.');
    } finally {
      // Once signed in, stay busy until AuthGuard navigates away, so the form
      // can't be submitted twice while the waiver lookup runs.
      if (!signedIn) setIsLoading(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView contentContainerStyle={styles.inner} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Create Account</Text>

        <Text style={styles.label}>Full Name</Text>
        <TextInput
          style={styles.input}
          value={fullName}
          onChangeText={setFullName}
          autoCapitalize="words"
          autoComplete="name"
          textContentType="name"
          placeholderTextColor={COLORS.grey[600]}
          placeholder="Jane Smith"
        />

        <Text style={styles.label}>Email</Text>
        <TextInput
          style={styles.input}
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          keyboardType="email-address"
          autoComplete="email"
          textContentType="emailAddress"
          placeholderTextColor={COLORS.grey[600]}
          placeholder="you@example.com"
        />

        <Text style={styles.label}>Phone (optional)</Text>
        <TextInput
          style={styles.input}
          value={phone}
          onChangeText={setPhone}
          keyboardType="phone-pad"
          autoComplete="tel"
          textContentType="telephoneNumber"
          placeholderTextColor={COLORS.grey[600]}
          placeholder="+44 7700 000000"
        />

        <Text style={styles.label}>Password</Text>
        <PasswordInput
          style={styles.input}
          value={password}
          onChangeText={setPassword}
          autoComplete="new-password"
          textContentType="newPassword"
          placeholder="Minimum 8 characters"
        />

        <Text style={styles.label}>Confirm Password</Text>
        <PasswordInput
          style={styles.input}
          value={confirmPassword}
          onChangeText={setConfirmPassword}
          autoComplete="new-password"
          textContentType="newPassword"
          placeholder="••••••••"
        />

        <Text style={styles.label}>Children (optional)</Text>
        <Text style={styles.hint}>
          Training with your kids, or signing up for them? Add each child here. You’ll sign their waivers next.
        </Text>
        {children.map((c, i) => (
          <View key={`${c.full_name}-${i}`} style={styles.childRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.childName}>{c.full_name}</Text>
              <Text style={styles.childDob}>Born {formatUKDate(fromISODate(c.date_of_birth))}</Text>
            </View>
            <TouchableOpacity
              onPress={() => setChildren((prev) => prev.filter((_, j) => j !== i))}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={`Remove ${c.full_name}`}
            >
              <Feather name="x" size={18} color={COLORS.grey[500]} />
            </TouchableOpacity>
          </View>
        ))}
        {showAddChild ? (
          <View style={styles.addChildForm}>
            <AddChildForm
              inputStyle={styles.childInput}
              onAdd={(child) => {
                setChildren((prev) => [...prev, child]);
                setShowAddChild(false);
              }}
            />
          </View>
        ) : (
          <TouchableOpacity
            style={styles.addChildLink}
            onPress={() => setShowAddChild(true)}
            accessibilityRole="button"
          >
            <Feather name="plus" size={16} color={COLORS.accent} />
            <Text style={styles.addChildText}>Add a child to my account</Text>
          </TouchableOpacity>
        )}

        <TouchableOpacity
          style={[styles.button, isLoading && styles.buttonDisabled]}
          onPress={handleRegister}
          disabled={isLoading}
          accessibilityRole="button"
          accessibilityLabel="Create account"
        >
          {isLoading
            ? <ActivityIndicator color={COLORS.white} />
            : <Text style={styles.buttonText}>Create Account</Text>
          }
        </TouchableOpacity>

        <Link href="/(auth)/login" asChild>
          <TouchableOpacity style={styles.linkButton}>
            <Text style={styles.linkText}>Already have an account? <Text style={styles.linkAccent}>Sign In</Text></Text>
          </TouchableOpacity>
        </Link>

        <TouchableOpacity
          style={styles.guestButton}
          onPress={() => router.replace('/(app)/home')}
          accessibilityRole="button"
          accessibilityLabel="Continue browsing without an account"
        >
          <Text style={styles.guestText}>Continue browsing</Text>
        </TouchableOpacity>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.black,
  },
  inner: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingVertical: 40,
  },
  title: {
    fontSize: 28,
    fontWeight: '800',
    color: COLORS.white,
    marginBottom: 32,
  },
  label: {
    color: COLORS.grey[400],
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 1,
    textTransform: 'uppercase',
    marginBottom: 8,
    marginTop: 16,
  },
  input: {
    backgroundColor: COLORS.grey[900],
    borderWidth: 1,
    borderColor: COLORS.grey[800],
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 14,
    color: COLORS.white,
    fontSize: 16,
  },
  hint: {
    color: COLORS.grey[500],
    fontSize: 13,
    lineHeight: 18,
  },
  childRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.grey[800],
  },
  childName: {
    color: COLORS.white,
    fontSize: 15,
    fontWeight: '600',
  },
  childDob: {
    color: COLORS.grey[400],
    fontSize: 13,
  },
  addChildForm: {
    marginTop: 8,
  },
  childInput: {
    backgroundColor: COLORS.grey[900],
    borderColor: COLORS.grey[800],
  },
  addChildLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingTop: 14,
  },
  addChildText: {
    color: COLORS.accent,
    fontSize: 15,
    fontWeight: '600',
  },
  button: {
    backgroundColor: COLORS.accent,
    borderRadius: 8,
    paddingVertical: 16,
    alignItems: 'center',
    marginTop: 32,
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  buttonText: {
    color: COLORS.white,
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  linkButton: {
    alignItems: 'center',
    marginTop: 24,
  },
  linkText: {
    color: COLORS.grey[400],
    fontSize: 14,
  },
  linkAccent: {
    color: COLORS.accent,
    fontWeight: '600',
  },
  guestButton: {
    alignItems: 'center',
    marginTop: 32,
    paddingVertical: 8,
  },
  guestText: {
    color: COLORS.grey[600],
    fontSize: 13,
    textDecorationLine: 'underline',
  },
});
