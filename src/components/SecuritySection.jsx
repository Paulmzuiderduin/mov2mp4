import { trackEvent } from '../utils/analytics';

export default function SecuritySection() {
  const answers = [
    ['Does converting MOV to MP4 reduce quality?', 'Fastest mode first copies the existing video and audio into an MP4 container without re-encoding, but only when the codecs are browser-compatible; otherwise it re-encodes to H.264/AAC. Best compatibility always re-encodes, which can change quality and file size.'],
    ['Can I convert an iPhone or QuickTime MOV?', 'Yes, you can select MOV videos from your iPhone, Mac, or another device. Support depends on the codecs inside the file and the memory available in your browser. A MOV extension alone does not guarantee compatibility.'],
    ['Why is a large video taking longer?', 'Conversion uses your device\'s processor and memory. Re-encoding a large or high-resolution video can take several minutes. Keep this tab open and watch the elapsed time. You can cancel and retry with a shorter clip.'],
    ['Why does my converted MP4 not play?', 'Fastest mode only copies codecs that browsers can play and re-encodes the rest to H.264/AAC. One exception: HEVC video may be copied, which some browsers (such as Firefox) cannot play. Choose Best compatibility in Conversion options to always export H.264 video and AAC audio. This takes longer.'],
    ['Are my videos uploaded?', 'No. FFmpeg WebAssembly runs locally in your browser using a single-thread conversion engine. Your videos stay on your device. Umami collects website usage and conversion events, including approximate file sizes and error categories, but not filenames or video content.'],
    ['Is this MOV to MP4 converter free?', 'Yes. There is no account, watermark, or payment required. Optional Ko-fi support is appreciated but never required. Browser memory and supported codecs limit which files can be converted.']
  ];

  return <section className="security-section">
    <h2>Free MOV to MP4 conversion, explained</h2>
    <p>Choose your MOV file, select Convert to MP4, then download the result. Conversion happens on your device.</p>
    <div className="faq-list">{answers.map(([question, answer]) => <details key={question}>
      <summary>{question}</summary><p>{answer}</p>
    </details>)}</div>
    <div className="support-footer">
      <p className="hint">Made by <a href="https://paulzuiderduin.com/">Paul Zuiderduin</a>. No video upload or account required.</p>
      <a
        className="support-link"
        href="https://ko-fi.com/paulzuiderduin"
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => trackEvent('support_clicked', { placement: 'security_footer', destination: 'kofi' })}
      >
        Support on Ko-fi
      </a>
    </div>
  </section>;
}
