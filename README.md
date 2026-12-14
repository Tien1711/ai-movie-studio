# 🎬 AI Movie Studio & Affiliate Video Creator

> **Nền tảng Tự Động Hóa Sản Xuất Phim Ngắn & Video Tiếp Thị Liên Kết (Affiliate Marketing) Bằng Trí Tuệ Nhân Tạo**
> Tối ưu hóa chuyển đổi cho TikTok Shop, Shopee Video, Facebook Reels và YouTube Shorts (Dọc 9:16 & Ngang 16:9).

---

## 🌟 Tính Năng Nổi Bật

### 1. 🛍️ Studio Tiếp Thị Liên Kết (Affiliate Video Engine)
- **4 Kiểu quay chuyên biệt (Shooting Styles)**:
  - 👤 **Người mẫu không lộ mặt**: Mẫu mặc/dùng sản phẩm, chỉ quay từ cổ trở xuống hoặc từ phía sau, loại bỏ hoàn toàn lỗi biến dạng mặt.
  - ✋ **Chỉ quay tay**: Cận cảnh đôi tay thao tác, đập hộp bóc hộp, xoay 360° trên nền bàn gỗ/đá cao cấp.
  - 📦 **Chỉ quay sản phẩm**: Quảng cáo studio 3D điện ảnh, xoay mâm 360°, hoàn toàn không có người hoặc tay.
  - 🧑 **KOC lộ mặt đầy đủ**: KOC review trực tiếp, biểu cảm hài hước, khóa chặt nhận diện khuôn mặt đồng nhất 100%.
- **4 Hình mẫu KOC Persona**:
  - 🧑 *Tuấn Bựa*: Nam 25 tuổi, hài hước bựa dí dỏm, đồng bộ giọng đọc `VieNeu-TTS: Adam bựa`.
  - 👩 *Trúc Linh*: Nữ 23 tuổi, tươi tắn rạng rỡ, giọng điệu ngọt ngào, review mỹ phẩm/gia dụng.
  - 👩‍💼 *Mai Phương*: Nữ chuyên gia 29 tuổi, thanh lịch uy tín, sản phẩm sức khỏe & cao cấp.
  - 🧔 *Hoàng Nam*: Nam reviewer 30 tuổi, lịch lãm nam tính, công nghệ & phong cách sống.
- **5 Framework Bán Hàng Triệu View**:
  - `PAS` (Problem - Agitate - Solution)
  - `Hài Hước / Bựa Troll` (Tối ưu riêng cho ⭐ Adam bựa)
  - `Review KOC & Đập Hộp Chân Thực`
  - `Before / After` (Biến hóa ngoạn mục)
  - `AIDA` (Attention - Interest - Desire - Action)

### 2. 🎙️ Hệ Thống Lồng Tiếng Đa Tầng (Multi-Engine TTS Manager)
- **VieNeu-TTS**: Giọng đọc nơ-ron tiếng Việt cảm xúc cao, hỗ trợ preset *Adam bựa*, *Trúc Ly*, *Mai Anh*.
- **OmniVoice**: Mô hình TTS đa ngôn ngữ (>600 ngôn ngữ) với voice design và zero-shot voice cloning.
- **Microsoft Edge-TTS**: Giọng đọc đám mây mượt mà (Hoài My, Nam Minh).
- Tự động ngắt nhịp, tạo phụ đề SRT đồng bộ mili-giây.

### 3. 🎞️ Bộ Hậu Kỳ Điện Ảnh Cao Cấp (Video Composer & Pipeline)
- **FFmpeg Concat Filter**: Ghép nối các phân cảnh mượt mà dứt khoát, loại bỏ 100% lỗi đứng hình/đóng băng frame.
- **Burn-in Subtitles**: Khắc phụ đề trực tiếp vào video, hỗ trợ font chữ lớn, viền đen sắc nét, chống lỗi ký tự đặc biệt và emoji.
- **Audio Ducking**: Tự động giảm âm lượng nhạc nền khi có tiếng thoại và nâng lên khi hết thoại.
- **Server-Sent Events (SSE)**: Theo dõi tiến trình render thời gian thực theo từng phân cảnh.

### 4. 🏭 Xưởng tự động (Auto Factory)
- **Một cú bấm ra nhiều video hoàn chỉnh**: chọn nguồn nội dung, số video (1–10), số cảnh mỗi video (3–8), phong cách hình ảnh (11 style), giọng đọc — bấm **Bắt đầu sản xuất**, xưởng tự viết kịch bản, đọc giọng, vẽ ảnh, dựng video và làm sẵn gói đăng bài cho từng video.
- **Nguồn nội dung tự động, không cần key mới**:
  - 📈 **Ý tưởng đang hot**: Google Trends Việt Nam (RSS công khai).
  - 📰 **Tin tức mới**: VnExpress RSS, tự động fallback sang Tuổi Trẻ nếu feed chính lỗi.
  - ✏️ **Tự nhập chủ đề**: mỗi dòng là một video (tối đa 10).
  - Kết quả RSS được cache 30 phút; nguồn lỗi thì tự dùng pool ý tưởng có sẵn và báo rõ trên giao diện.
- **Gói đăng bài (.zip) cho mỗi video hoàn tất**: video `final.mp4`, `thumbnail.jpg` (trích frame đầu, đúng khung hình), `title.txt`, `description.txt` (tiêu đề + mô tả + hashtag tự sinh), `subtitles.srt` (nếu có), `metadata.json`.
- **Giới hạn**: chưa đăng thẳng lên YouTube/TikTok (cần OAuth, ngoài phạm vi) — nút **Đăng bài** mở gói đăng bài để sao chép tiêu đề/mô tả hoặc tải file `.zip` về đăng tay.

### 5. 📖 Truyện thành video (Story-to-Video)
- **Truyện dài → video từng chương**: mỗi chương thành 1 tập video (9:16 / 16:9 / 1:1, kèm phụ đề), chạy qua hàng đợi batch có sẵn — không pipeline dựng mới.
- **Nguồn truyện** (6 tab): kho tác phẩm có sẵn, tìm trên web (Wikipedia/Wikisource tiếng Việt, không cần key), nhập từ link, tải file lên (TXT/MD/DOCX/EPUB, tối đa 60MB), dán văn bản (tối đa 500.000 ký tự), xào nấu AI.
- **Tách chương**: theo tiêu đề Chương/Hồi/Phần (số Ả Rập, La Mã hoặc chữ), không có tiêu đề thì cắt theo độ dài (mặc định 6.000 ký tự/chương, cấu hình được).
- **Xào nấu AI — chuyển thể deterministic, không dùng LLM ngoài**: 5 chế độ (Video Ngắn 60s / ma mị kiểu Nguyễn Ngọc Ngạn / Hồi hộp & Gay cấn / Triết lý & Chữa lành / Tóm tắt nhanh). Lời thoại lấy từ câu văn gốc đã gọn lại, không bịa thêm tình tiết; kịch bản sửa trực tiếp được ở UI trước khi tạo video.
- **Giới hạn**: kho có sẵn chỉ gồm 4 truyện dân gian bản kể lại ngắn (Tấm Cám, Thạch Sanh, Ăn Khế Trả Vàng, Bí Ẩn Con Ma Nhà Họ Hứa) — toàn văn truyện dài lấy qua web/file/dán văn bản. PDF chưa hỗ trợ — chuyển sang DOCX/TXT trước khi tải lên.

---

## 🚀 Hướng Dẫn Cài Đặt & Khởi Chạy

### 1. Yêu cầu hệ thống
- Python 3.12 (phiên bản dùng để chạy CI)
- FFmpeg (Tự động tải qua `imageio-ffmpeg` hoặc cài đặt hệ thống)
- Gateway Muse2API tại `http://localhost:18610` hoặc gateway Browser theo mục bên dưới.

### 2. Cài đặt thư viện
```bash
git clone https://github.com/Tien1711/ai-movie-studio.git
cd ai-movie-studio

# Cài đặt các gói phụ thuộc
pip install -r requirements.txt
```

### 3. Cấu hình môi trường
Sao chép file `.env.example` thành `.env` và điều chỉnh thông số:
```bash
cp .env.example .env
```

Nội dung `.env`:
```env
MUSE2API_URL=http://localhost:18610
MUSE2API_KEY=
STUDIO_HOST=127.0.0.1
STUDIO_API_KEY=
MAX_CONCURRENT=12
PORT=8000
```

### 4. Khởi chạy Studio
```bash
python app.py
```
Mở [Studio trên máy này](http://127.0.0.1:8000). Điền `MUSE2API_KEY` do gateway cấp để dùng các tính năng render.

Để truy cập Studio từ máy khác, đặt `STUDIO_HOST=0.0.0.0` và cấp một `STUDIO_API_KEY` riêng. Dùng HTTPS khi triển khai qua mạng. Trình duyệt dùng phiên đăng nhập có thời hạn 12 giờ sau khi nhập khóa. Các công cụ gọi API có thể tiếp tục gửi header `X-API-Key`.

### 5. Kết nối qua Chrome hoặc Edge

#### Viết và đạo diễn phim ngắn

Mở **Trợ lý kịch bản** và chọn **Mở bản nháp mẫu “Đừng gõ lại”** để đọc thử 12 cảnh của Bến Lau. Mỗi lần bấm tạo một bản riêng, chưa gửi yêu cầu viết, vẽ hay dựng. Các nhân vật và tình huống trong mẫu này là hư cấu.

Ở chế độ **Phim ngắn**, Studio yêu cầu Muse lập dàn ý chung trước khi viết nhóm cảnh đầu tiên. Dàn ý gồm biến cố trong hai giây đầu, câu hỏi chính, điều có thể mất, chi tiết gieo trước, bước ngoặt, lựa chọn và hình ảnh kết. Mỗi nhóm cảnh nhận lại dàn ý, những diễn biến đã viết và số từ tối đa theo thời lượng. Bản thảo thiếu chỉ đạo cảnh, trùng diễn biến hoặc quá dài được yêu cầu sửa một lần. Khi viết tiếp sau gián đoạn, Studio dùng lại dàn ý đã lưu.

Trợ lý mặc định dùng chế độ này. Biểu mẫu viết theo chủ đề tự chọn cho phim từ 1 đến 3 phút khi không nạp skill. Chọn **Theo khối cảnh** để giữ bố cục cũ. Chỉnh diễn biến, dàn cảnh, điểm cắt và âm thanh trong **Sửa cảnh**. Trước khi dựng, thử đọc liền các cảnh và kiểm tra xem mỗi hành động có dẫn đến lựa chọn tiếp theo không. Công cụ kiểm tra được cấu trúc, còn mức độ cuốn hút cần được đánh giá qua người xem.

#### Sản xuất và kiểm tra từng tập trong Studio

Trong dự án có kịch bản theo cảnh, chọn **Kiểm tra clip** để đo kỹ thuật trên máy. Có thể bật gửi ảnh mẫu sang Muse để đánh giá hình ảnh. Chế độ kiểm tra giữ nguyên phim, cờ duyệt và trạng thái trước đó. Đọc kết quả từng cảnh trong báo cáo, kể cả khi phim đã xuất.

**Sản xuất** yêu cầu Muse Browser. Trước khi tạo tư liệu, có thể nhập hồ sơ nhân vật và giọng của một tập cùng loạt, rồi ghi các chi tiết cần nối tiếp. Studio lưu từng bước và kiểm tra ảnh, clip cùng tệp xuất. Khi có lỗi, hãy xem báo cáo trước khi tiếp tục. Các đoạn dựng song song có thể thiếu khung cuối của cảnh liền trước. Chọn tuần tự nếu hai cảnh phụ thuộc trực tiếp vào nhau.

- Hạn mức của một lần chạy tính theo lượt tạo chân dung, ảnh cảnh và clip. Lệnh viết, chấm hình, số lần thử nội bộ của nhà cung cấp và phí dịch vụ được tính riêng.
- Khi có mã tác vụ và đầu vào còn khớp, tiếp tục sẽ hỏi lại kết quả cũ. Chọn gửi mới khi đã kiểm tra cuộc trò chuyện để tránh tốn thêm lượt. Lượt chưa xác nhận hoặc bị mất mã cần đối chiếu thủ công.
- Sáu khung hình mẫu giúp phát hiện sai trang phục, bố cục và nhân vật. Để duyệt diễn xuất, âm sắc hay khớp môi, cần xem và nghe bản phim.
- Để so lời Việt với kịch bản ở chế độ tiếng gốc, cài `python -m pip install -r requirements-speech.txt` và đặt `STUDIO_WHISPER_PATH` tới thư mục mô hình Whisper đa ngôn ngữ dạng CTranslate2 đã tải sẵn. Studio chạy trên CPU. Chênh lệch bản chép cần nghe lại, không tự đặt thêm clip vì sai chữ.
- Ảnh bìa gồm ba phương án từ khung hình phim. Điểm xếp hạng dựa trên sáng tối và chi tiết. Khi chọn một phương án thủ công, ảnh đó sẽ thay ảnh bìa hiện tại.

#### Kiểm tra trước khi phát hành

Chạy `python scripts/check_muse_ready.py --port 8001 --expected 5 --production` trên bản thử sau khi chạy thật qua từng profile. Dùng cổng tương ứng với bản đang kiểm tra. Lệnh chỉ đọc trạng thái, không gửi yêu cầu dựng.

Kiểm tra này yêu cầu mã Studio và gateway khớp tệp trên đĩa, đúng phiên bản tiện ích, không còn việc đang chạy hoặc xếp hàng, mỗi profile đã trả video và cả nhóm có ít nhất một phản hồi phân tích ảnh trong giờ vừa qua. Dữ liệu được ghi từ khi khởi động gateway. Trạng thái thành công ở đây xác nhận đường truyền trả kết quả, còn việc đọc được MP4, nội dung phản hồi và chất lượng phim do Studio kiểm tra riêng. Không phát hành nếu các bước đó chưa đạt.

#### Vận hành Muse Browser 1.5.32 trên Windows

- Mở `start_studio_production.bat` từ thư mục nguồn. Studio dùng cổng 8001 và mặc định đọc bản triển khai tại `E:\AI-Movie-Studio-Production`. Có thể đặt biến môi trường Windows `STUDIO_RELEASE_DIR` trước khi chạy. Dùng cùng phiên bản mã trong hai thư mục. Studio 8000 dùng hàng đợi riêng.
- Bộ giám sát production kiểm tra cổng của Studio và gateway mỗi 5 giây. Sau 3 lần liên tiếp bị từ chối kết nối, chương trình mở lại dịch vụ tương ứng. Khoảng cách giữa các lần thử tăng từ 30 giây đến 10 phút. Cổng đang có tiến trình lắng nghe, lỗi HTTP hoặc phản hồi chậm sẽ không kích hoạt thêm bản sao. Nhật ký khởi động lại nằm trong `workspace/_settings/gateway-recovery.log` và `studio-recovery.log` ở thư mục triển khai.
- Khi bảo trì, tạo tệp trống `workspace/_settings/muse-watch.pause` trong thư mục triển khai rồi chờ ít nhất một chu kỳ kiểm tra trước khi đóng dịch vụ. Xóa tệp để tiếp tục. Cơ chế này hoạt động khi tiến trình giám sát còn mở. Chương trình không tự đăng nhập Muse hoặc đăng ký chạy cùng Windows.
- Trong chế độ song song, Studio kiểm tra lại số profile mỗi 8 giây nếu còn khả năng tăng số cảnh độc lập. Các cảnh trong cùng đoạn nối khung hình vẫn giữ thứ tự. Xem số lượt tạo ảnh và video thành công, thất bại và thời gian trung bình trong phần profile Chrome. Số liệu dựa trên tối đa 2.000 tác vụ gần nhất trong 24 giờ và không tính các yêu cầu chat.
- Đặt `MUSE_BROWSER_MEDIA_DIR` trong `.env` nếu cần chuyển tệp tạm sang ổ khác. Khi đổi thư mục, chờ hàng đợi rảnh và sao chép tệp cần giữ trước khi nạp lại gateway. Bộ đệm giữ media tối đa 24 giờ, có thể dọn sớm khi vượt 4 GiB. Các tệp đã tải trọn vẹn trong phiên được ưu tiên dọn trước. Thư mục dự án lưu riêng các cảnh đã nhập thành công.
- Nếu Studio hỏi lại một tác vụ có tệp tạm bị mất, gateway thử đọc lại đúng lượt trò chuyện một lần khi còn mã tác vụ, có đường dẫn cuộc trò chuyện và profile gốc đang rảnh. Thời hạn đọc lại là 3 phút. Nếu không thể lấy lại, gateway báo lỗi để người vận hành kiểm tra Muse. Bước này không gửi lại yêu cầu tạo phim.
- Gateway lưu hai bản nhật ký tác vụ `browser-submissions.json` và `browser-submissions.json.bak`. Nếu bản chính không đọc được do JSON hỏng, gateway giữ tệp lỗi với hậu tố `.corrupt-…` và phục hồi từ bản sao. Khi cả hai hỏng, kiểm tra lịch sử Muse trước khi tạo lại vì gateway không còn đủ thông tin để nối lượt cũ. Không đưa thư mục `workspace` lên Git.

Khi dùng Muse Browser với 5 profile, chạy `python scripts/check_muse_ready.py` sau khi mở Studio. Lệnh chỉ đọc trạng thái, không gửi yêu cầu dựng phim. Dùng `--port` và `--expected` nếu cổng hoặc số profile khác mặc định. Mã thoát 0 cho biết Studio đang dùng thời gian chờ kịch bản 360 giây, Pool đã bật và tất cả profile đều sẵn sàng với đúng phiên bản tiện ích trong dự án.

Kiểm tra bản chạy production bằng `python scripts/check_muse_ready.py --port 8001 --wait 45`. Lệnh so sánh mã bản dựng của Studio và gateway đang chạy với các tệp trên đĩa. Nếu khác, chờ hết tác vụ rồi đóng đúng dịch vụ cũ và mở lại `start_studio_production.bat`. Trạng thái sẵn sàng chỉ xác nhận kết nối và phiên bản. Cần kiểm tra việc trả tệp bằng một tác vụ thực.

Với Muse Browser, gateway ghi tạm nội dung và ảnh tham chiếu của các yêu cầu chưa chuyển cho worker trong `workspace/_settings/*.queued.json`. Tệp được dọn khi giao việc. Hãy giữ thư mục này riêng tư. Sau khi khởi động lại, gateway chỉ chuyển tiếp tác vụ còn chờ, chưa giao và chưa quá 30 phút. Nếu đã có dấu mốc cuộc trò chuyện, gateway chỉ dò kết quả cũ. Nếu dừng giữa lúc giao việc và ghi dấu mốc, kiểm tra lượt đó trong Muse trước khi tạo lại. Khi cả hai tệp hàng đợi đều hỏng, Studio dừng ghi để bảo vệ các dự án.

Nếu Studio báo đang kết nối lại, hãy để cảnh tiếp tục chạy. Khi đã có mã tác vụ trình duyệt, Studio truy vấn lại mã đó trong thời hạn chờ của cảnh. Việc tải lại tiện ích nên thực hiện lúc profile rảnh. Sau khi sửa Python, khởi động lại máy chủ Studio khi hàng đợi trống để nạp mã mới.

Studio mặc định dùng `MUSE_PROVIDER=muse2api`. Chế độ `browser` dùng phiên Muse đã đăng nhập để tạo kịch bản, ảnh và video. Cửa sổ riêng sử dụng driver [Muse-Chat-MCP](https://github.com/duclm1x1/Muse-Chat-MCP). Profile Chrome đã ghép nối sử dụng tiện ích của Studio.

1. Cài Node.js 22 và Chrome hoặc Edge. Clone [Muse-Chat-MCP](https://github.com/duclm1x1/Muse-Chat-MCP) vào thư mục riêng và chạy `npm install` tại đó. Studio đã kiểm tra giao diện driver tại commit `6c00e8c`.
2. Trong `.env` của Studio, điền đường dẫn tuyệt đối vào `MUSE_CHAT_MCP_DIR` và tạo một khóa ngẫu nhiên riêng cho `MUSE_BROWSER_KEY`. Gateway dùng cổng `MUSE_BROWSER_PORT` (mặc định `18787`). Với Edge, thêm `MUSE_CHANNEL=msedge`.
3. Từ thư mục Studio, chạy lệnh sau và giữ gateway chạy. Đăng nhập Muse trong cửa sổ do gateway mở nếu bạn chọn dùng cửa sổ riêng. Đặt `MUSE_BROWSER_OPEN_SEPARATE=0` nếu chỉ dùng profile Chrome đã ghép nối.

   ```bash
   node --env-file=.env scripts/muse_browser_gateway.mjs
   ```

4. Vào **Cài đặt → Kết nối Muse**, chọn **Muse Browser (Chrome / Edge)** và bấm **Kiểm tra kết nối**. Bấm **Lưu chế độ** rồi khởi động lại Studio để áp dụng. Để quay lại API, chọn **Muse2API** trong cùng menu, lưu và khởi động lại. Studio ưu tiên lựa chọn đã lưu trên giao diện. `MUSE_PROVIDER` trong `.env` dùng làm mặc định trước khi lưu.

Browser xử lý một yêu cầu tại một thời điểm. Khi dùng ảnh tham chiếu, tải ảnh lên Studio. Gateway chờ ảnh hoặc video của lượt hiện tại kể cả khi phần văn bản đã hoàn thành. Gateway hỗ trợ liên kết chia sẻ và media nội tuyến như ảnh WebP, video MP4 hoặc WebM. Cửa sổ riêng dùng `downloadMedia` của Muse-Chat-MCP để lấy tệp nội tuyến. Tiện ích gửi tệp từ profile đã ghép nối sang gateway theo từng gói. Tệp nội tuyến được giữ tối đa một giờ, nên tải clip Quick Video về nếu cần lưu lâu hơn. Các luồng dựng phim tải media vào workspace.

Trong **Cài đặt → Kết nối Muse → Cuộc trò chuyện Muse**, chọn **Chỉ dùng chat chính** để gửi yêu cầu vào cuộc trò chuyện chính của tài khoản Muse. Các yêu cầu chạy sau khi lưu dùng lựa chọn mới. Với profile Chrome đã ghép nối, chế độ này cần tiện ích **AI Movie Studio – Muse Profile** phiên bản 1.2.0 trở lên.

Từ tiện ích **1.5.17**, Studio ghi nhận lượt chat trước khi tab gửi lệnh tạo media. Trong vòng 20 phút, gateway có thể tiếp tục tìm kết quả trên đúng profile sau khi tab tải lại hoặc gateway khởi động lại. Tác vụ clip trong MuseStudio có thể nối lại sau khi Studio khởi động lại nếu các cảnh đang xử lý đã lưu được mã tác vụ. Khi Muse yêu cầu đăng nhập hoặc xác nhận, mở đúng profile để hoàn tất.

Từ **1.5.37**, mỗi profile dùng một tab Muse cho Studio. Nút mở Muse, trình khởi động và bộ giám sát dùng lại tab đang mở hoặc đang tải. Tiện ích chỉ tự đóng bản trùng ở trang chủ chạy nền khi có thể kiểm tra an toàn. Các tab ghim, đang phát âm thanh, chứa bản nháp hoặc đang xử lý được giữ lại. Nếu kiểm tra `--production` báo thừa tab, hãy lưu nội dung đang soạn và đóng tab phụ khi đã dùng xong. Khi ô nhập chưa xuất hiện, Studio thử lại trên cùng tab và giãn thời gian giữa các lần tải lại.

Từ **1.5.38**, nếu trang đã tải xong nhưng ô nhập vẫn mất sau 10 giây, tiện ích có thể đưa cửa sổ Muse đang chạy nền lên trước khoảng 0,45 giây để đánh thức trang, sau đó nhường lại tiêu điểm. Mỗi profile thử nhiều nhất một lần trong ba phút. Tiện ích bỏ qua bước này khi có lượt đang xử lý trên tab, bản nháp, tệp đính kèm, hộp thoại hoặc yêu cầu xác nhận.

Từ **1.5.39**, dòng “Message” tạm thời khi Muse khởi động chưa đủ để nhận việc. Tiện ích kiểm tra ô nhập, các điều khiển và dấu hiệu đang tải trong tin nhắn cuối. Ô nhập phải ổn định ít nhất 2,5 giây. Khi ô nhập tạm đang trống ở nền, tiện ích có thể kích hoạt nó để Muse tải giao diện thật. Bước này không gửi tin nhắn.

Từ **1.5.20**, tiện ích đã nạp từ thư mục `chrome-muse-profile` tự nhận bản mới trong cùng thư mục. Đặt số phiên bản mới trong `manifest.json` sau khi đã lưu các tệp mã của bản phát hành. Tiện ích đợi tab Muse ở nền và profile rảnh trước khi tự nạp. Với các profile còn chạy bản cũ, nạp **1.5.20** một lần trong Chrome để bật tính năng này.

Tỷ lệ khung hình và thời lượng là yêu cầu trong prompt. Kiểm tra tệp thực tế để xác nhận thông số đầu ra. [Thông số đo bằng ffprobe trong Muse Manual](https://github.com/duclm1x1/Muse-Chat-MCP/blob/6c00e8c/manual/MUSE_MANUAL.md)

#### Dùng profile Chrome đã đăng nhập Muse

1. Mở profile cần dùng từ Chrome. Trong profile đó, vào `chrome://extensions`, bật **Chế độ dành cho nhà phát triển**, rồi chọn **Tải tiện ích đã giải nén** và trỏ tới thư mục `chrome-muse-profile` của Studio.
2. Trong **Cài đặt → Kết nối Muse → Muse Browser**, bấm **Tạo mã ghép nối**. Mở tiện ích **AI Movie Studio – Muse Profile** trong profile Chrome đích, nhập tên để nhận biết profile và dán mã. Tiện ích mở một tab Muse dành cho Studio, dùng phiên đang đăng nhập trong profile này. Điền đúng cổng gateway nếu bạn đã thay cổng mặc định.
3. Bấm **Tải lại profile** để xem trạng thái. Gateway tự chọn profile đầu tiên khi người dùng chưa chọn chế độ riêng. Khi có nhiều profile, chọn profile muốn dùng trong menu. Lựa chọn có hiệu lực ngay khi gateway rảnh.

Giữ tab Muse của tiện ích mở khi render. Nếu Studio báo Muse đang chờ xác nhận, xem yêu cầu và bấm xác nhận trong tab đó để tiếp tục. Sau khi cập nhật tiện ích, bấm **Tải lại** tại `chrome://extensions`, rồi bấm **Mở tab Muse cho Studio** trong tiện ích. Profile đã ghép nối được lưu lại. Nếu phiên Muse hết hạn, đăng nhập lại trong profile đang dùng.

---

## 📁 Cấu Trúc Dự Án

```text
ai_movie_studio/
├── app.py                     # Máy chủ FastAPI chính, REST APIs, SSE streams
├── affiliate_engine.py        # Động cơ Tiếp Thị Liên Kết: Kịch bản, KOC, 4 Kiểu quay
├── batch_engine.py            # Động cơ render song song đa luồng qua Muse2API
├── composer.py                # Xử lý hậu kỳ FFmpeg: Ghép clip, trộn nhạc, khắc phụ đề
├── tts_manager.py             # Quản lý âm thanh đa engine: VieNeu, OmniVoice, Edge-TTS
├── prompt_templates.py        # Thư viện mẫu prompt điện ảnh cho phim AI
├── shot_desk.py               # Bảng điều khiển phân cảnh (Shot Desk)
├── static/
│   └── index.html             # Giao diện Web Studio hiện đại (Dark theme điện ảnh)
├── requirements.txt           # Danh mục thư viện Python
├── .env.example               # Mẫu cấu hình môi trường
├── .gitignore                 # Quy tắc loại trừ tệp rác / tệp media lớn
└── test_affiliate_suite.py    # Bộ kiểm thử tự động toàn diện module Affiliate
```

---

## 🧪 Kiểm Thử Hệ Thống (Test Suite)

Để kiểm tra tính toàn vẹn của hệ thống:
```bash
python test_affiliate_suite.py
```
Kết quả kiểm thử tự động xác nhận 6/6 tính năng hoạt động hoàn hảo:
```text
✅ test_templates_catalog PASSED (Categories + Frameworks + KOC + 4 Shooting Styles)
✅ test_shooting_styles_prompts PASSED (Faceless + Hands + Product + KOC Face)
✅ test_local_script_generator_with_styles PASSED
✅ test_local_script_generator_hai_bua PASSED
✅ test_api_generate_script_endpoint PASSED (HTTP faceless shooting style)
✅ test_api_render_affiliate_endpoint PASSED (Job ID: d6ebaf615951)
🎉 TẤT CẢ 6/6 TESTS AFFILIATE MARKETING ĐÃ PASS 100%!
```

### CI (GitHub Actions)

Workflow `.github/workflows/ci.yml` chạy kiểm thử tự động trên Ubuntu và Windows với Python 3.12 khi push hoặc mở pull request vào `main`. Cài Node.js để chạy các bài kiểm thử JavaScript.

```bash
python -m pip install -r requirements.txt pytest==8.3.4
node --check static/js/app.js
node --check static/js/ui.js
node --test scripts/test_muse_browser_gateway.mjs
python -m pytest -q --ignore=test_audit_fixes.py --ignore=test_new_audit_fixes.py --ignore=test_e2e_video_subtitles.py --ignore=test_tts_multi_engine.py
```

Chạy riêng bốn tệp kiểm thử tích hợp khi đã cấu hình Studio, Muse2API và dịch vụ TTS cần thiết.

---

## 📄 Bản Quyền
Phát triển cho hệ sinh thái sáng tạo nội dung số tự động hóa.
