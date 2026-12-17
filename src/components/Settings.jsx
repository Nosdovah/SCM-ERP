import { useState, useEffect } from 'react';
import { Shield, Trash2, UserPlus } from 'lucide-react';
import { ERP_ROLES } from '../data/v2Data';
import { apiService } from '../services/apiService';

export default function Settings({ session, language }) {
  const [activeTab, setActiveTab] = useState('profile'); // 'profile' | 'team'
  
  // Profile State
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newCompany, setNewCompany] = useState('');
  const [newRole, setNewRole] = useState('');
  const [updateMsg, setUpdateMsg] = useState(null);
  const [companiesList, setCompaniesList] = useState([]);

  // Team State
  const [teamMembers, setTeamMembers] = useState([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('Viewer');

  // Billing / invoice issuer profile (QA run 5 #2 & #4)
  const [billing, setBilling] = useState(null);
  const [billingMsg, setBillingMsg] = useState(null);
  const [billingSaving, setBillingSaving] = useState(false);

  const BILLING_FIELDS = [
    { key: 'legal_name', label: 'Nama Perusahaan (di faktur)' },
    { key: 'address', label: 'Alamat' },
    { key: 'city', label: 'Kota' },
    { key: 'postal_code', label: 'Kode Pos' },
    { key: 'npwp', label: 'NPWP' },
    { key: 'phone', label: 'Telepon' },
    { key: 'email', label: 'Email Penagihan' },
    { key: 'bank_name', label: 'Nama Bank' },
    { key: 'bank_account', label: 'No. Rekening' },
    { key: 'bank_holder', label: 'Atas Nama Rekening' },
    { key: 'invoice_note', label: 'Catatan di Faktur (mis. "Pembayaran paling lambat sesuai termin")' }
  ];
  
  const userCompany = session?.user?.user_metadata?.company_name;
  const userRole = session?.user?.user_metadata?.role || 'Viewer';

  useEffect(() => {
    let ignore = false;
    if (activeTab === 'team' && userCompany) {
      apiService.company.users()
        .then((data) => { if (!ignore && Array.isArray(data)) setTeamMembers(data); })
        .catch((err) => { console.warn('[settings] team load failed:', err?.message); });
    }
    if (activeTab === 'profile') {
      apiService.company.list()
        .then((data) => { if (!ignore && Array.isArray(data)) setCompaniesList(data); })
        .catch((err) => { console.warn('[settings] company list failed:', err?.message); });
    }
    if (activeTab === 'billing') {
      apiService.company.profile()
        .then((data) => { if (!ignore && data) setBilling({ ...data }); })
        .catch((err) => { if (!ignore) setBillingMsg({ type: 'error', text: err?.message || 'Gagal memuat profil faktur' }); });
    }
    return () => {
      ignore = true;
    };
  }, [activeTab, userCompany]);

  const handleInvite = async (e) => {
    e.preventDefault();
    if (userRole !== 'Admin') {
      alert(language === 'id' ? "Hanya Admin yang dapat mengundang anggota tim." : "Only Admins can invite team members.");
      return;
    }
    try {
      const data = await apiService.company.addUser({ user_email: inviteEmail, role: inviteRole });
      const created = Array.isArray(data) ? data[0] : data;
      if (created) setTeamMembers([created, ...teamMembers]);
      setInviteEmail('');
    } catch (err) {
      alert((language === 'id' ? "Gagal menambahkan pengguna: " : "Failed to add user: ") + (err?.message || 'unknown error'));
    }
  };

  const handleRemoveMember = async (id) => {
    if (userRole !== 'Admin') return;
    if (!window.confirm(language === 'id' ? "Hapus pengguna ini dari direktori perusahaan?" : "Remove this user from the company directory?")) return;

    try {
      await apiService.company.removeUser(id);
      setTeamMembers(teamMembers.filter(t => t.id !== id));
    } catch (err) {
      alert((language === 'id' ? "Gagal menghapus pengguna: " : "Failed to remove user: ") + (err?.message || 'unknown error'));
    }
  };

  const handleUpdateProfile = async (e) => {
    e.preventDefault();
    setUpdateMsg(null);
    const payload = {};
    if (newEmail) payload.email = newEmail;
    if (newPassword) payload.password = newPassword;
    if (newCompany) payload.company_name = newCompany.trim().toUpperCase();
    if (newRole) payload.role = newRole;

    if (Object.keys(payload).length === 0) return;

    try {
      const result = await apiService.auth.updateProfile(payload);
      // The server re-signs the session so the new tenant/role takes effect
      // without a logout (previously only Supabase knew about the change).
      if (result?.session?.token) {
        localStorage.setItem('moai_auth_token', result.session.token);
        const stored = JSON.parse(localStorage.getItem('moai_auth_session') || '{}');
        localStorage.setItem('moai_auth_session', JSON.stringify({
          ...stored,
          user: result.user || stored.user,
          token: result.session.token,
          access_token: result.session.token
        }));
      }
      setUpdateMsg({ type: 'success', text: language === 'id' ? 'Profil berhasil diperbarui! Muat ulang halaman untuk melihat lingkungan ERP Anda yang diperbarui.' : 'Profile updated successfully! Refresh the page to see your updated ERP environment.' });
      setNewEmail('');
      setNewPassword('');
      setNewCompany('');
      setNewRole('');
    } catch (err) {
      setUpdateMsg({ type: 'error', text: err?.message || 'Update failed' });
    }
  };

  const handleSaveBilling = async (e) => {
    e.preventDefault();
    if (!billing) return;
    setBillingMsg(null);
    setBillingSaving(true);
    try {
      const payload = { ...billing };
      ['billing', 'id', 'company_name', 'created_at', 'updated_at', 'missing'].forEach((k) => delete payload[k]);
      const saved = await apiService.company.saveProfile(payload);
      setBilling({ ...saved });
      setBillingMsg({ type: 'success', text: 'Profil faktur disimpan. Invoice berikutnya memakai data ini; invoice lama tetap memakai snapshot saat terbit.' });
    } catch (err) {
      setBillingMsg({ type: 'error', text: err?.message || 'Gagal menyimpan profil faktur' });
    } finally {
      setBillingSaving(false);
    }
  };

  return (
    <div className="help-page animate-fade-in" style={{ maxWidth: '800px', margin: '0 auto', padding: '2rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2rem' }}>
        <h2>{language === 'id' ? 'Pengaturan Sistem' : 'System Settings'}</h2>
        <div style={{ backgroundColor: '#e0e7ff', color: '#4338ca', padding: '0.5rem 1rem', borderRadius: '2rem', fontSize: '0.875rem', fontWeight: '600' }}>
          {language === 'id' ? 'Peran:' : 'Role:'} {userRole}
        </div>
      </div>

      <div style={{ display: 'flex', gap: '1rem', borderBottom: '1px solid var(--border-color)', marginBottom: '2rem' }}>
        <button 
          style={{ padding: '0.75rem 1.5rem', background: 'none', border: 'none', borderBottom: activeTab === 'profile' ? '3px solid var(--primary-color)' : '3px solid transparent', color: activeTab === 'profile' ? 'var(--primary-color)' : 'var(--text-muted)', fontWeight: '600', cursor: 'pointer' }}
          onClick={() => setActiveTab('profile')}
        >
          {language === 'id' ? 'Profil Saya' : 'My Profile'}
        </button>
        <button 
          style={{ padding: '0.75rem 1.5rem', background: 'none', border: 'none', borderBottom: activeTab === 'team' ? '3px solid var(--primary-color)' : '3px solid transparent', color: activeTab === 'team' ? 'var(--primary-color)' : 'var(--text-muted)', fontWeight: '600', cursor: 'pointer' }}
          onClick={() => setActiveTab('team')}
        >
          {language === 'id' ? 'Manajemen Tim' : 'Team Management'}
        </button>
        <button
          id="tab-billing"
          style={{ padding: '0.75rem 1.5rem', background: 'none', border: 'none', borderBottom: activeTab === 'billing' ? '3px solid var(--primary-color)' : '3px solid transparent', color: activeTab === 'billing' ? 'var(--primary-color)' : 'var(--text-muted)', fontWeight: '600', cursor: 'pointer' }}
          onClick={() => setActiveTab('billing')}
        >
          {language === 'id' ? 'Faktur & PPN' : 'Billing & Tax'}
        </button>
      </div>

      {activeTab === 'profile' ? (
        <div style={{ maxWidth: '600px' }}>
          <p style={{marginBottom: '2rem', color: 'var(--text-muted)'}}>
            {language === 'id' ? 'Perbarui alamat email akun, kata sandi, atau afiliasi perusahaan Anda.' : 'Update your account email address, password, or company affiliation.'}
          </p>
          {updateMsg && (
            <div style={{ padding: '1rem', marginBottom: '1.5rem', borderRadius: '0.5rem', backgroundColor: updateMsg.type === 'error' ? '#fee2e2' : '#dcfce7', color: updateMsg.type === 'error' ? '#b91c1c' : '#15803d', border: `1px solid ${updateMsg.type === 'error' ? '#f87171' : '#86efac'}` }}>
              {updateMsg.text}
            </div>
          )}
          <form onSubmit={handleUpdateProfile} style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem', background: 'white', padding: '2rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
        <div className="form-group">
          <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: '500', color: 'var(--text-main)', fontSize: '0.875rem' }}>{language === 'id' ? 'Alamat Email Baru' : 'New Email Address'}</label>
          <input type="email" placeholder={language === 'id' ? 'Biarkan kosong untuk mempertahankan saat ini' : 'Leave blank to keep current'} value={newEmail} onChange={e => setNewEmail(e.target.value)} style={{ padding: '0.75rem', borderRadius: '0.5rem', border: '1px solid var(--border-color)', width: '100%', outline: 'none' }} />
        </div>
        <div className="form-group">
          <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: '500', color: 'var(--text-main)', fontSize: '0.875rem' }}>{language === 'id' ? 'Kata Sandi Baru' : 'New Password'}</label>
          <input type="password" placeholder={language === 'id' ? 'Biarkan kosong untuk mempertahankan saat ini' : 'Leave blank to keep current'} value={newPassword} onChange={e => setNewPassword(e.target.value)} style={{ padding: '0.75rem', borderRadius: '0.5rem', border: '1px solid var(--border-color)', width: '100%', outline: 'none' }} />
        </div>
        <div className="form-group">
          <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: '500', color: 'var(--text-main)', fontSize: '0.875rem' }}>{language === 'id' ? 'Perbarui Perusahaan / Organisasi' : 'Update Company / Organization'}</label>
          <input type="text" list="companies-list" placeholder={language === 'id' ? 'Cth. APPLE (Peringatan: Ini akan mengubah ruang kerja ERP Anda)' : 'e.g. APPLE (Warning: This will change your ERP workspace)'} value={newCompany} onChange={e => setNewCompany(e.target.value)} style={{ padding: '0.75rem', borderRadius: '0.5rem', border: '1px solid var(--border-color)', width: '100%', outline: 'none' }} />
          <datalist id="companies-list">
            {companiesList.map(c => <option key={c.name} value={c.name} />)}
          </datalist>
        </div>
        <div className="form-group">
          <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: '500', color: 'var(--text-main)', fontSize: '0.875rem' }}>{language === 'id' ? 'Tetapkan Peran Sistem (RBAC)' : 'Assign System Role (RBAC)'}</label>
          <select value={newRole} onChange={e => setNewRole(e.target.value)} style={{ padding: '0.75rem', borderRadius: '0.5rem', border: '1px solid var(--border-color)', width: '100%', outline: 'none' }}>
            <option value="">{language === 'id' ? 'Biarkan kosong untuk mempertahankan saat ini' : 'Leave blank to keep current'}</option>
            {ERP_ROLES.map(r => (
              <option key={r.id} value={r.id}>{language === 'id' ? r.labelID : r.labelEN}</option>
            ))}
          </select>
        </div>
        <button type="submit" className="btn btn-primary" style={{ alignSelf: 'flex-start', padding: '0.75rem 1.5rem' }}>{language === 'id' ? 'Perbarui Profil' : 'Update Profile'}</button>
      </form>
        </div>
      ) : activeTab === 'billing' ? (
        <div style={{ maxWidth: '640px' }}>
          <p style={{ marginBottom: '1.25rem', color: 'var(--text-muted)' }}>
            Data ini dipakai sebagai kop faktur: nama badan, alamat, NPWP, rekening pembayaran, dan pengaturan PPN.
          </p>
          {billingMsg && (
            <div style={{ padding: '0.9rem 1rem', marginBottom: '1rem', borderRadius: '0.5rem', backgroundColor: billingMsg.type === 'error' ? '#fee2e2' : '#dcfce7', color: billingMsg.type === 'error' ? '#b91c1c' : '#15803d', border: `1px solid ${billingMsg.type === 'error' ? '#f87171' : '#86efac'}`, fontSize: '0.85rem' }}>
              {billingMsg.text}
            </div>
          )}
          {billing?.billing && !billing.billing.complete && (
            <div id="billing-incomplete" style={{ padding: '0.9rem 1rem', marginBottom: '1rem', borderRadius: '0.5rem', backgroundColor: '#fffbeb', border: '1px solid #fde68a', color: '#92400e', fontSize: '0.82rem' }}>
              {billing.billing.missing?.length > 0 && (
                <>Faktur belum lengkap — isi: <strong>{billing.billing.missing.join(', ')}</strong>. </>
              )}
              {billing.billing.placeholder_fields?.length > 0 && (
                <>Masih ada data dummy/placeholder pada: <strong>{billing.billing.placeholder_fields.join(', ')}</strong>. Pengiriman &amp; cetak faktur diblokir sampai data asli diisi.</>
              )}
            </div>
          )}
          {!billing ? (
            <div style={{ color: 'var(--text-muted)' }}>Memuat profil faktur…</div>
          ) : (
            <form onSubmit={handleSaveBilling} style={{ display: 'flex', flexDirection: 'column', gap: '1rem', background: 'white', padding: '1.5rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
              {BILLING_FIELDS.map((f) => (
                <div key={f.key}>
                  <label style={{ display: 'block', marginBottom: '0.35rem', fontWeight: '500', color: 'var(--text-main)', fontSize: '0.85rem' }}>{f.label}</label>
                  <input
                    id={`billing-${f.key}`}
                    type="text"
                    value={billing[f.key] || ''}
                    onChange={(e) => setBilling({ ...billing, [f.key]: e.target.value })}
                    style={{ padding: '0.6rem 0.7rem', borderRadius: '0.5rem', border: '1px solid var(--border-color)', width: '100%', outline: 'none' }}
                  />
                </div>
              ))}
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.85rem', fontWeight: '600' }}>
                  <input
                    id="billing-ppn-enabled"
                    type="checkbox"
                    checked={!!billing.ppn_enabled}
                    onChange={(e) => setBilling({ ...billing, ppn_enabled: e.target.checked })}
                  />
                  Pungut PPN
                </label>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <label style={{ fontSize: '0.85rem', fontWeight: '600' }}>Tarif (%)</label>
                  <input
                    id="billing-ppn-rate"
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    value={billing.ppn_rate ?? 11}
                    onChange={(e) => setBilling({ ...billing, ppn_rate: e.target.value })}
                    style={{ padding: '0.4rem 0.6rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', width: '90px' }}
                  />
                </div>
                <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  {billing.ppn_enabled ? 'Faktur menampilkan DPP + PPN.' : 'Faktur mencetak "PPN tidak dipungut".'}
                </span>
              </div>
              <button type="submit" id="btn-save-billing" disabled={billingSaving} className="btn btn-primary" style={{ alignSelf: 'flex-start', padding: '0.7rem 1.4rem', opacity: billingSaving ? 0.7 : 1 }}>
                {billingSaving ? 'Menyimpan…' : 'Simpan Profil Faktur'}
              </button>
            </form>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', gap: '2rem', alignItems: 'flex-start' }}>
          {userRole === 'Admin' && (
            <div className="portlet" style={{ flex: '0 0 300px', padding: '1.5rem' }}>
              <h4 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <UserPlus size={18} /> {language === 'id' ? 'Undang Anggota' : 'Invite Member'}
              </h4>
              <form onSubmit={handleInvite} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.875rem', fontWeight: '600', marginBottom: '0.25rem' }}>{language === 'id' ? 'Alamat Email' : 'Email Address'}</label>
                  <input required type="email" placeholder="colleague@company.com" value={inviteEmail} onChange={e => setInviteEmail(e.target.value)} style={{ width: '100%', padding: '0.5rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)' }} />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.875rem', fontWeight: '600', marginBottom: '0.25rem' }}>{language === 'id' ? 'Peran Akses' : 'Access Role'}</label>
                  <select value={inviteRole} onChange={e => setInviteRole(e.target.value)} style={{ width: '100%', padding: '0.5rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)' }}>
                    {ERP_ROLES.map(r => (
                      <option key={r.id} value={r.id}>{language === 'id' ? r.labelID : r.labelEN}</option>
                    ))}
                  </select>
                </div>
                <button type="submit" className="btn btn-primary" style={{ marginTop: '0.5rem' }}>{language === 'id' ? 'Tambahkan ke Direktori' : 'Add to Directory'}</button>
              </form>
            </div>
          )}
          
          <div className="portlet" style={{ flex: 1, padding: '1.5rem' }}>
            <h4 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <Shield size={18} /> {language === 'id' ? `Direktori ${userCompany}` : `${userCompany} Directory`}
            </h4>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.875rem' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #e2e8f0', textAlign: 'left', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '0.75rem', fontWeight: '600' }}>{language === 'id' ? 'Alamat Email' : 'Email Address'}</th>
                  <th style={{ padding: '0.75rem', fontWeight: '600' }}>{language === 'id' ? 'Peran Terhubung' : 'Assigned Role'}</th>
                  <th style={{ padding: '0.75rem', fontWeight: '600', textAlign: 'right' }}>{language === 'id' ? 'Aksi' : 'Actions'}</th>
                </tr>
              </thead>
              <tbody>
                {teamMembers.map((member, idx) => (
                  <tr key={member.id} style={{ borderBottom: '1px solid #e2e8f0', backgroundColor: idx % 2 === 0 ? 'white' : '#f8fafc' }}>
                    <td style={{ padding: '0.75rem', fontWeight: '500' }}>{member.user_email}</td>
                    <td style={{ padding: '0.75rem' }}>
                      <span style={{ backgroundColor: member.role === 'Admin' ? '#fee2e2' : '#e0e7ff', color: member.role === 'Admin' ? '#dc2626' : '#4338ca', padding: '2px 8px', borderRadius: '12px', fontSize: '0.75rem', fontWeight: 'bold' }}>
                        {member.role}
                      </span>
                    </td>
                    <td style={{ padding: '0.75rem', textAlign: 'right' }}>
                      {userRole === 'Admin' && (
                        <button onClick={() => handleRemoveMember(member.id)} style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', padding: '4px' }}>
                          <Trash2 size={16} />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {teamMembers.length === 0 && (
                  <tr>
                    <td colSpan="3" style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)' }}>
                      {language === 'id' ? 'Belum ada anggota tim yang ditambahkan.' : 'No team members added yet.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
