using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace IdleDeck;

internal static class CrxSignature
{
    // CRX3 wire format: Chromium components/crx_file/crx3.proto and crx_verifier.cc.
    internal static string VerifyCrx3(string path, string expectedId, CancellationToken cancellation = default)
    {
        using var stream = File.OpenRead(path);
        using var reader = new BinaryReader(stream, Encoding.UTF8, leaveOpen: true);
        if (stream.Length < 12 || reader.ReadUInt32() != 0x34327243 || reader.ReadUInt32() != 3)
            throw new InvalidDataException("A loja não retornou um pacote CRX3 válido.");
        var length = reader.ReadUInt32();
        if (length > 4 * 1024 * 1024 || length > stream.Length - 12)
            throw new InvalidDataException("O cabeçalho do pacote é inválido.");
        var fields = Fields(reader.ReadBytes((int)length));
        var signed = Single(fields, 10000);
        var declaredId = Single(Fields(signed), 1);
        if (declaredId.Length != 16 || EncodeId(declaredId) != expectedId)
            throw new InvalidDataException("O pacote recebido não corresponde ao link informado.");
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        hash.AppendData(Encoding.UTF8.GetBytes("CRX3 SignedData\0"));
        var size = new byte[4];
        BinaryPrimitives.WriteInt32LittleEndian(size, signed.Length);
        hash.AppendData(size);
        hash.AppendData(signed);
        var buffer = new byte[81920];
        int read;
        while ((read = stream.Read(buffer)) > 0)
        {
            cancellation.ThrowIfCancellationRequested();
            hash.AppendData(buffer, 0, read);
        }
        var digest = hash.GetHashAndReset();
        foreach (var (field, data) in fields.Where(f => f.Number is 2 or 3))
        {
            var proof = Fields(data);
            var key = Single(proof, 1);
            var signature = Single(proof, 2);
            if (EncodeId(SHA256.HashData(key).AsSpan(0, 16)) != expectedId)
                continue;
            try
            {
                bool valid;
                if (field == 2)
                {
                    using var rsa = RSA.Create();
                    rsa.ImportSubjectPublicKeyInfo(key, out var used);
                    valid = used == key.Length && rsa.KeySize >= 2048 && rsa.VerifyHash(digest, signature, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
                }
                else
                {
                    using var ecdsa = ECDsa.Create();
                    ecdsa.ImportSubjectPublicKeyInfo(key, out var used);
                    valid = used == key.Length && ecdsa.VerifyHash(digest, signature, DSASignatureFormat.Rfc3279DerSequence);
                }
                if (valid)
                    return Convert.ToBase64String(key);
            }
            catch (CryptographicException) { }
        }
        throw new InvalidDataException("A assinatura da extensão não pôde ser confirmada.");
    }

    internal static string EncodeId(ReadOnlySpan<byte> bytes)
    {
        var text = new StringBuilder(bytes.Length * 2);
        foreach (var value in bytes)
        {
            text.Append((char)('a' + (value >> 4)));
            text.Append((char)('a' + (value & 15)));
        }
        return text.ToString();
    }
    private static byte[] Single(List<(int Number, byte[] Data)> fields, int number)
    {
        var values = fields.Where(f => f.Number == number).ToArray();
        return values.Length == 1 ? values[0].Data : throw new InvalidDataException("O cabeçalho da extensão é inválido.");
    }
    private static List<(int Number, byte[] Data)> Fields(byte[] bytes)
    {
        var fields = new List<(int, byte[])>();
        var position = 0;
        ulong Varint()
        {
            ulong value = 0;
            for (var shift = 0; shift < 64; shift += 7)
            {
                if (position >= bytes.Length)
                    break;
                var b = bytes[position++];
                if (shift == 63 && b > 1)
                    break;
                value |= (ulong)(b & 127) << shift;
                if ((b & 128) == 0)
                    return value;
            }
            throw new InvalidDataException("O cabeçalho da extensão está incompleto.");
        }
        while (position < bytes.Length)
        {
            if (fields.Count > 64)
                throw new InvalidDataException("O cabeçalho da extensão é muito complexo.");
            var tag = Varint();
            var number = checked((int)(tag >> 3));
            if (number == 0)
                throw new InvalidDataException("O cabeçalho da extensão é inválido.");
            var wire = tag & 7;
            if (wire == 0)
            {
                Varint();
                continue;
            }
            var count = wire switch
            {
                1 => 8UL,
                2 => Varint(),
                5 => 4UL,
                _ => throw new InvalidDataException("O cabeçalho da extensão é inválido.")
            };
            if (count > (ulong)(bytes.Length - position))
                throw new InvalidDataException("O cabeçalho da extensão está incompleto.");
            if (wire == 2)
                fields.Add((number, bytes.AsSpan(position, (int)count).ToArray()));
            position += (int)count;
        }
        return fields;
    }
}
