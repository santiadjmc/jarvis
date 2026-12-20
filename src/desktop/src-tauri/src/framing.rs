use thiserror::Error;

pub const FRAME_VERSION: u8 = 1;
pub const ID_BYTES: usize = 16;
pub const SEQ_BYTES: usize = 4;
pub const HEADER_BYTES: usize = 1 + ID_BYTES + SEQ_BYTES;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioFrame {
    pub version: u8,
    pub request_id: String,
    pub seq: u32,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum FramingError {
    #[error("requestId must be a UUID")]
    InvalidRequestId,
    #[error("audio frame is {0} bytes, shorter than the {HEADER_BYTES}-byte header")]
    TooShort(usize),
    #[error("unsupported audio frame version {0}")]
    UnsupportedVersion(u8),
}

pub fn is_request_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(i, b)| match i {
        8 | 13 | 18 | 23 => *b == b'-',
        _ => b.is_ascii_hexdigit(),
    })
}

pub fn uuid_to_bytes(uuid: &str) -> Result<[u8; ID_BYTES], FramingError> {
    if !is_request_id(uuid) {
        return Err(FramingError::InvalidRequestId);
    }
    let digits: Vec<u8> = uuid
        .bytes()
        .filter(|b| *b != b'-')
        .map(|b| (b as char).to_digit(16).unwrap_or(0) as u8)
        .collect();
    let mut out = [0u8; ID_BYTES];
    for (i, pair) in digits.chunks(2).enumerate() {
        out[i] = (pair[0] << 4) | pair[1];
    }
    Ok(out)
}

pub fn bytes_to_uuid(bytes: &[u8; ID_BYTES]) -> String {
    let mut hex = String::with_capacity(36);
    for (i, byte) in bytes.iter().enumerate() {
        if matches!(i, 4 | 6 | 8 | 10) {
            hex.push('-');
        }
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

pub fn encode(request_id: &str, seq: u32, payload: &[u8]) -> Result<Vec<u8>, FramingError> {
    let id = uuid_to_bytes(request_id)?;
    let mut out = Vec::with_capacity(HEADER_BYTES + payload.len());
    out.push(FRAME_VERSION);
    out.extend_from_slice(&id);
    out.extend_from_slice(&seq.to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

pub fn decode(data: &[u8]) -> Result<AudioFrame, FramingError> {
    if data.len() < HEADER_BYTES {
        return Err(FramingError::TooShort(data.len()));
    }
    if data[0] != FRAME_VERSION {
        return Err(FramingError::UnsupportedVersion(data[0]));
    }
    let mut id = [0u8; ID_BYTES];
    id.copy_from_slice(&data[1..1 + ID_BYTES]);
    let mut seq = [0u8; SEQ_BYTES];
    seq.copy_from_slice(&data[1 + ID_BYTES..HEADER_BYTES]);
    Ok(AudioFrame {
        version: data[0],
        request_id: bytes_to_uuid(&id),
        seq: u32::from_be_bytes(seq),
        payload: data[HEADER_BYTES..].to_vec(),
    })
}

pub fn peek_request_id(data: &[u8]) -> Option<String> {
    if data.len() < 1 + ID_BYTES {
        return None;
    }
    let mut id = [0u8; ID_BYTES];
    id.copy_from_slice(&data[1..1 + ID_BYTES]);
    Some(bytes_to_uuid(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "3f2b8c1e-9a47-4d65-b1e0-5c7a2d9f4e10";
    const ID_HEX: &str = "3f2b8c1e9a474d65b1e05c7a2d9f4e10";

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn header_is_version_raw_uuid_and_big_endian_seq() {
        let frame = encode(ID, 0x0102_0304, &[9, 8, 7]).unwrap();
        assert_eq!(HEADER_BYTES, 21);
        assert_eq!(frame.len(), 24);
        assert_eq!(frame[0], FRAME_VERSION);
        assert_eq!(hex(&frame[1..17]), ID_HEX);
        assert_eq!(&frame[17..21], &[1, 2, 3, 4]);
        assert_eq!(&frame[21..], &[9, 8, 7]);
    }

    #[test]
    fn round_trips_including_empty_payloads_and_sequence_limits() {
        for seq in [0u32, 1, 65535, u32::MAX] {
            let payload: Vec<u8> = (0..50u32).map(|i| ((i * 7) % 256) as u8).collect();
            let decoded = decode(&encode(ID, seq, &payload).unwrap()).unwrap();
            assert_eq!(decoded.request_id, ID);
            assert_eq!(decoded.seq, seq);
            assert_eq!(decoded.version, 1);
            assert_eq!(decoded.payload, payload);
        }
        let empty = decode(&encode(ID, 3, &[]).unwrap()).unwrap();
        assert!(empty.payload.is_empty());
        assert_eq!(
            bytes_to_uuid(&uuid_to_bytes(&ID.to_uppercase()).unwrap()),
            ID
        );
    }

    #[test]
    fn decoding_reads_from_the_start_of_a_larger_buffer_slice() {
        let frame = encode(ID, 7, &[1, 2, 3, 4]).unwrap();
        let mut pool = vec![0xff; 5];
        pool.extend_from_slice(&frame);
        pool.extend_from_slice(&[0xff; 5]);
        let decoded = decode(&pool[5..5 + frame.len()]).unwrap();
        assert_eq!(decoded.request_id, ID);
        assert_eq!(decoded.seq, 7);
        assert_eq!(decoded.payload, vec![1, 2, 3, 4]);
    }

    #[test]
    fn malformed_headers_are_reported() {
        let good = encode(ID, 1, &[0; 4]).unwrap();
        assert_eq!(decode(&good[..20]), Err(FramingError::TooShort(20)));
        assert_eq!(
            decode(&good[..20]).unwrap_err().to_string(),
            "audio frame is 20 bytes, shorter than the 21-byte header"
        );
        assert!(decode(&[]).is_err());
        let mut wrong = good.clone();
        wrong[0] = 2;
        assert_eq!(decode(&wrong), Err(FramingError::UnsupportedVersion(2)));
        assert_eq!(
            decode(&wrong).unwrap_err().to_string(),
            "unsupported audio frame version 2"
        );
        assert_eq!(peek_request_id(&good).as_deref(), Some(ID));
        assert_eq!(peek_request_id(&[0; 5]), None);
        assert_eq!(
            encode("not-a-uuid", 0, &[]),
            Err(FramingError::InvalidRequestId)
        );
    }

    #[test]
    fn request_id_check_matches_the_shared_pattern() {
        assert!(is_request_id(ID));
        assert!(is_request_id(&ID.to_uppercase()));
        assert!(!is_request_id("3f2b8c1e9a474d65b1e05c7a2d9f4e10"));
        assert!(!is_request_id("3f2b8c1e-9a47-4d65-b1e0-5c7a2d9f4e1g"));
    }
}
